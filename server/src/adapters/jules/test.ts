import { access, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
} from "../types.js";
import {
  asString,
  ensureCommandResolvable,
  ensurePathInEnv,
  parseObject,
} from "../utils.js";
import { JULES_ADAPTER_TYPE } from "./constants.js";

function summarizeStatus(checks: AdapterEnvironmentCheck[]): AdapterEnvironmentTestResult["status"] {
  if (checks.some((check) => check.level === "error")) return "fail";
  if (checks.some((check) => check.level === "warn")) return "warn";
  return "pass";
}

function readEnv(config: Record<string, unknown>): Record<string, string> {
  const raw = parseObject(config.env);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") env[k] = v;
  }
  return env;
}

function pick(config: Record<string, unknown>, env: Record<string, string>, key: string, envKey: string): string {
  return asString(config[key], "") || env[envKey] || process.env[envKey]?.trim() || "";
}

export async function testEnvironment(
  ctx: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const config = parseObject(ctx.config);
  const env = readEnv(config);

  const bridgePath = pick(config, env, "bridgePath", "JULES_BRIDGE_PATH");
  if (!bridgePath) {
    checks.push({
      code: "jules_bridge_path_missing",
      level: "error",
      message: "jules adapter requires a bridge path.",
      hint: "Set adapterConfig.bridgePath or env.JULES_BRIDGE_PATH to jules-bridge.mjs.",
    });
  } else {
    try {
      const info = await stat(bridgePath);
      if (!info.isFile()) throw new Error("not a file");
      await access(bridgePath, fsConstants.R_OK);
      checks.push({ code: "jules_bridge_path_ok", level: "info", message: `Bridge script found: ${bridgePath}` });
    } catch (err) {
      checks.push({
        code: "jules_bridge_path_invalid",
        level: "error",
        message: err instanceof Error ? err.message : "Bridge script is not readable",
        detail: bridgePath,
      });
    }
  }

  const nodeBin = asString(config.nodeBin, "node");
  try {
    const runtimeEnv = ensurePathInEnv({ ...process.env, ...env });
    await ensureCommandResolvable(nodeBin, process.cwd(), runtimeEnv);
    checks.push({ code: "jules_node_ok", level: "info", message: `Node runtime is executable: ${nodeBin}` });
  } catch (err) {
    checks.push({
      code: "jules_node_unresolvable",
      level: "error",
      message: err instanceof Error ? err.message : "Node runtime is not executable",
      detail: nodeBin,
    });
  }

  const source = pick(config, env, "source", "JULES_SOURCE");
  checks.push(
    source
      ? { code: "jules_source_present", level: "info", message: `Configured source: ${source}` }
      : {
          code: "jules_source_missing",
          level: "error",
          message: "jules adapter requires a source.",
          hint: "Set adapterConfig.source to sources/github-<org>-<repo> (see the bridge `sources` command).",
        },
  );

  const apiKey = pick(config, env, "apiKey", "JULES_API_KEY");
  checks.push(
    apiKey
      ? { code: "jules_api_key_present", level: "info", message: "JULES_API_KEY is set." }
      : {
          code: "jules_api_key_missing",
          level: "warn",
          message: "JULES_API_KEY is not set in this context.",
          hint: "Inject the Jules key via Paperclip secrets into env.JULES_API_KEY before running.",
        },
  );

  return {
    adapterType: ctx.adapterType ?? JULES_ADAPTER_TYPE,
    status: summarizeStatus(checks),
    checks,
    testedAt: new Date().toISOString(),
  };
}
