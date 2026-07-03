import type { AdapterExecutionContext, AdapterExecutionResult } from "../types.js";
import {
  asBoolean,
  asNumber,
  asString,
  buildInvocationEnvForLogs,
  buildPaperclipEnv,
  ensurePathInEnv,
  parseObject,
  resolveCommandForLogs,
  runChildProcess,
} from "../utils.js";
import {
  BRIDGE_EXIT_AUTH,
  BRIDGE_EXIT_NEEDS_HUMAN,
  CHILD_TIMEOUT_GRACE_SEC,
  DEFAULT_WATCH_TIMEOUT_SEC,
  JULES_ADAPTER_TYPE,
  JULES_AWAITING_PLAN_APPROVAL,
  JULES_TERMINAL_FAILURE,
  JULES_TERMINAL_SUCCESS,
} from "./constants.js";

type BridgeResult = {
  sessionId?: string | null;
  id?: string | null;
  name?: string | null;
  url?: string | null;
  state?: string | null;
  pullRequestUrl?: string | null;
  outputs?: Array<{ pullRequest?: { url?: string } }>;
};

function readEnvConfig(config: Record<string, unknown>): Record<string, string> {
  const raw = parseObject(config.env);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") env[k] = v;
  }
  return env;
}

/** Config value → env fallback → process.env fallback. */
function resolveValue(
  config: Record<string, unknown>,
  env: Record<string, string>,
  key: string,
  envKey: string,
  fallback = "",
): string {
  const direct = asString(config[key], "");
  if (direct) return direct;
  if (env[envKey]) return env[envKey];
  return process.env[envKey]?.trim() || fallback;
}

/** Build the coding-task prompt Jules should run. Explicit config wins; otherwise
 *  derive a compact instruction from the Paperclip task context. */
function buildPrompt(ctx: AdapterExecutionContext): string {
  const configured = asString(ctx.config.prompt, "") || asString(ctx.config.promptTemplate, "");
  if (configured.trim()) return configured.trim();
  return [
    "You are JulesCoder, a Paperclip coding agent running through Google Jules.",
    "Scope: low-risk coding changes on this already-connected GitHub repository only.",
    "Do not touch production, secrets, credentials, or customer data. Open a pull request for review.",
    "",
    "Paperclip task context JSON:",
    JSON.stringify(ctx.context, null, 2),
  ].join("\n");
}

function pullRequestUrlFrom(result: BridgeResult): string | null {
  if (result.pullRequestUrl) return result.pullRequestUrl;
  for (const o of result.outputs ?? []) {
    if (o?.pullRequest?.url) return o.pullRequest.url;
  }
  return null;
}

/** The bridge prints one pretty-printed JSON object to stdout (the run wrapper on
 *  success, or the raw session on a plan-approval pause). Parse it defensively —
 *  fall back to the last {...} block if extra noise leaked onto stdout. */
function parseBridgeResult(stdout: string): BridgeResult | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as BridgeResult;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as BridgeResult;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export type BridgeProcResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
};

/** Pure mapping from a jules-bridge process result to a Paperclip run result.
 *  Kept separate from execute() so the state machine can be unit-tested without
 *  spawning a child process. */
export function mapBridgeOutcome(
  proc: BridgeProcResult,
  watchTimeoutSec: number,
): AdapterExecutionResult {
  const result = parseBridgeResult(proc.stdout);
  const sessionId = result?.sessionId || result?.id || result?.name?.replace(/^sessions\//, "") || null;
  const sessionUrl = result?.url ?? null;
  const pullRequestUrl = result ? pullRequestUrlFrom(result) : null;
  const state = result?.state ?? null;
  const links: Record<string, unknown> = { state, sessionUrl, pullRequestUrl };

  if (proc.timedOut) {
    return {
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: true,
      sessionId,
      errorMessage: `Jules bridge timed out after ${watchTimeoutSec}s`,
      resultJson: links,
    };
  }

  const exitCode = proc.exitCode ?? -1;

  // Success: session reached a terminal COMPLETED state.
  if (exitCode === 0 && state === JULES_TERMINAL_SUCCESS) {
    return {
      exitCode: 0,
      signal: proc.signal,
      timedOut: false,
      provider: "jules",
      sessionId,
      summary: pullRequestUrl
        ? `Jules session COMPLETED — PR ${pullRequestUrl}`
        : `Jules session COMPLETED (${sessionUrl ?? sessionId ?? "no link"})`,
      resultJson: links,
    };
  }

  // Needs a human: session paused awaiting plan approval (bridge exit 3).
  if (exitCode === BRIDGE_EXIT_NEEDS_HUMAN || state === JULES_AWAITING_PLAN_APPROVAL) {
    return {
      exitCode,
      signal: proc.signal,
      timedOut: false,
      sessionId,
      errorMessage:
        state === JULES_AWAITING_PLAN_APPROVAL
          ? `Jules session awaiting plan approval — review at ${sessionUrl ?? sessionId ?? "the session"}`
          : `Jules bridge needs attention (exit ${exitCode})`,
      resultJson: links,
    };
  }

  // Anything else is a failure. Note the bridge's `run` exits 0 even for a
  // terminal FAILED session, so a non-COMPLETED state must not read as success —
  // synthesize a non-zero code when the bridge itself returned 0.
  const failureExitCode = exitCode !== 0 ? exitCode : 1;
  const errorMessage =
    state === JULES_TERMINAL_FAILURE
      ? `Jules session FAILED (${sessionUrl ?? sessionId ?? "no link"})`
      : exitCode === BRIDGE_EXIT_AUTH
        ? "Jules bridge auth/config error — check JULES_API_KEY and source"
        : exitCode !== 0
          ? `Jules bridge exited with code ${exitCode}`
          : `Jules bridge returned unexpected state ${state ?? "(none)"}`;

  return {
    exitCode: failureExitCode,
    signal: proc.signal,
    timedOut: false,
    sessionId,
    errorMessage,
    resultJson: { ...links, stderr: proc.stderr.slice(-2000) },
  };
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, config, onMeta } = ctx;
  const env = readEnvConfig(config);

  const bridgePath = resolveValue(config, env, "bridgePath", "JULES_BRIDGE_PATH");
  if (!bridgePath) {
    throw new Error(
      "jules adapter missing bridgePath (set adapterConfig.bridgePath or env.JULES_BRIDGE_PATH to jules-bridge.mjs)",
    );
  }
  const source = resolveValue(config, env, "source", "JULES_SOURCE");
  if (!source) {
    throw new Error(
      "jules adapter missing source (set adapterConfig.source to sources/github-<org>-<repo>)",
    );
  }
  const apiKey = resolveValue(config, env, "apiKey", "JULES_API_KEY");
  if (!apiKey) {
    throw new Error("jules adapter missing JULES_API_KEY (inject via secrets into env.JULES_API_KEY)");
  }

  const nodeBin = asString(config.nodeBin, "node");
  const startingBranch = resolveValue(config, env, "startingBranch", "JULES_STARTING_BRANCH");
  // Plan-approval is a hard guardrail: default ON, and do NOT auto-approve — an
  // unapproved plan surfaces back to Paperclip for a human/board decision.
  const requirePlanApproval = asBoolean(config.requirePlanApproval, true);
  const autoApprove = asBoolean(config.autoApprove, false);
  const autoPr = asBoolean(config.autoPr, true);
  const watchTimeoutSec = asNumber(config.timeoutSec, DEFAULT_WATCH_TIMEOUT_SEC);
  const intervalSec = asNumber(config.intervalSec, 0);

  const prompt = buildPrompt(ctx);

  const args = [bridgePath, "run", "--source", source, "--prompt", prompt];
  if (startingBranch) args.push("--branch", startingBranch);
  if (requirePlanApproval) args.push("--require-plan-approval");
  if (autoApprove) args.push("--auto-approve");
  if (autoPr) args.push("--auto-pr");
  args.push("--timeout", String(watchTimeoutSec));
  if (intervalSec > 0) args.push("--interval", String(intervalSec));

  // JULES_API_KEY must reach the child even when supplied inline as apiKey.
  const childEnv: Record<string, string> = { ...buildPaperclipEnv(agent), ...env, JULES_API_KEY: apiKey };
  const cwd = asString(config.cwd, process.cwd());
  const runtimeEnv = ensurePathInEnv({ ...process.env, ...childEnv });
  const resolvedCommand = await resolveCommandForLogs(nodeBin, cwd, runtimeEnv);
  const loggedEnv = buildInvocationEnvForLogs(childEnv, {
    runtimeEnv,
    includeRuntimeKeys: ["HOME"],
    resolvedCommand,
  });
  // Never surface the key, and drop the free-text prompt from the logged argv.
  loggedEnv.JULES_API_KEY = "[redacted]";
  const loggedArgs = args.map((a) => (a === prompt ? "[prompt redacted]" : a));

  if (onMeta) {
    await onMeta({
      adapterType: JULES_ADAPTER_TYPE,
      command: resolvedCommand,
      cwd,
      commandArgs: loggedArgs,
      env: loggedEnv,
      commandNotes: [
        `Jules source: ${source}`,
        `plan-approval: ${requirePlanApproval ? "on" : "off"}${autoApprove ? " (auto-approve)" : ""}`,
      ],
    });
  }

  const proc = await runChildProcess(runId, nodeBin, args, {
    cwd,
    env: childEnv,
    timeoutSec: watchTimeoutSec + CHILD_TIMEOUT_GRACE_SEC,
    graceSec: 15,
    onLog: ctx.onLog,
  });

  return mapBridgeOutcome(proc, watchTimeoutSec);
}
