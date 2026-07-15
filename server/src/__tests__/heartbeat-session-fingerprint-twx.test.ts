import { describe, expect, it } from "vitest";
import {
  buildEffectiveRunSessionConfigMetadata,
  buildTaskSessionWorkspaceConfigFingerprintValue,
  coerceMasterRuntimeFallbackConfig,
  resolveTaskSessionConfigFreshness,
} from "../services/heartbeat.ts";

// TWX regression coverage for the 2026-07-10 token-burn audit fixes.
//
// 1) Session-reuse fingerprint: metadata is persisted as __paperclip* keys in
//    agent_task_sessions.session_params_json. Adapter session codecs whitelist
//    adapter-owned keys and strip that metadata, so the freshness decision MUST
//    receive the RAW persisted params — feeding it codec-decoded params makes
//    every run reset with "effective run configuration fingerprint metadata is
//    missing" and re-ingest its full context.
// 2) Master-runtime failover: the coerced fallback config must pin the target
//    runtime's cheap lane instead of inheriting the adapter default
//    (claude-local defaults to claude-fable-5).

type FreshnessInput = Parameters<typeof resolveTaskSessionConfigFreshness>[0];

const CONFIG_METADATA = {
  fingerprint: "v1:sha256:stable-fingerprint",
  version: 1,
  categories: ["adapterConfig"],
  categoryFingerprints: { adapterConfig: "sha256:adapter-config" },
} as unknown as FreshnessInput["configMetadata"];

const RAW_PERSISTED_SESSION_PARAMS = {
  sessionId: "thread-1",
  cwd: "/repo",
  __paperclipConfiguredModel: "gpt-5.6-sol",
  __paperclipConfigFingerprint: "v1:sha256:stable-fingerprint",
  __paperclipConfigFingerprintVersion: 1,
  __paperclipConfigCategories: ["adapterConfig"],
  __paperclipConfigCategoryFingerprints: { adapterConfig: "sha256:adapter-config" },
};

// What an adapter session codec (e.g. codex-local) returns for the same row:
// adapter-owned keys only, __paperclip* metadata stripped.
const CODEC_DECODED_SESSION_PARAMS = {
  sessionId: "thread-1",
  cwd: "/repo",
};

describe("TWX session fingerprint freshness reads raw persisted params", () => {
  it("reuses the session when raw persisted params carry an unchanged fingerprint", () => {
    const decision = resolveTaskSessionConfigFreshness({
      hasTaskSession: true,
      configuredModel: "gpt-5.6-sol",
      taskSessionParams: RAW_PERSISTED_SESSION_PARAMS,
      configMetadata: CONFIG_METADATA,
    });
    expect(decision).toMatchObject({
      reset: false,
      reasons: [],
      changedCategories: [],
      storedFingerprint: "v1:sha256:stable-fingerprint",
    });
  });

  it("codec-decoded params lose the fingerprint and force a reset (the bug the call site must avoid)", () => {
    const decision = resolveTaskSessionConfigFreshness({
      hasTaskSession: true,
      configuredModel: "gpt-5.6-sol",
      taskSessionParams: CODEC_DECODED_SESSION_PARAMS,
      configMetadata: CONFIG_METADATA,
    });
    expect(decision.reset).toBe(true);
    expect(decision.reasons).toContain(
      "effective run configuration fingerprint metadata is missing",
    );
    expect(decision.storedFingerprint).toBeNull();
  });

  it("timer wakes still reset by design, but without the missing-metadata reason", () => {
    const wakeReason = "wake reason is heartbeat_timer (timer-driven wake starts fresh)";
    const decision = resolveTaskSessionConfigFreshness({
      hasTaskSession: true,
      configuredModel: "gpt-5.6-sol",
      taskSessionParams: RAW_PERSISTED_SESSION_PARAMS,
      configMetadata: CONFIG_METADATA,
      wakeResetReason: wakeReason,
    });
    expect(decision.reset).toBe(true);
    expect(decision.reasons).toEqual([wakeReason]);
    expect(decision.storedFingerprint).toBe("v1:sha256:stable-fingerprint");
  });
});

describe("TWX session fingerprint ignores task metadata churn", () => {
  const stableWorkspaceConfig = {
    requestedMode: "isolated_workspace",
    effectiveMode: "isolated_workspace",
    projectId: "project-1",
    projectWorkspaceId: "project-workspace-1",
    executionWorkspaceId: "execution-workspace-1",
    projectPolicy: { workspaceStrategy: { type: "git_worktree" } },
    issueWorkMode: "standard",
    issueExecutionPolicy: null,
    issueSettings: { branchName: "fix/TWX-1368" },
    trustPreset: {
      kind: "standard",
      preset: "standard",
      boundary: null,
      sourcePresets: {},
    },
    reusableExecutionWorkspaceConfig: null,
    existingExecutionWorkspace: null,
  };

  it("does not fingerprint broad issue/project update timestamps", () => {
    const beforeComment = {
      ...stableWorkspaceConfig,
      issueConfigRevisionAt: "2026-07-10T14:40:00.000Z",
      projectConfigRevisionAt: "2026-07-10T13:00:00.000Z",
    };
    const afterComment = {
      ...stableWorkspaceConfig,
      issueConfigRevisionAt: "2026-07-10T14:47:00.000Z",
      projectConfigRevisionAt: "2026-07-10T14:45:00.000Z",
    };

    expect(buildTaskSessionWorkspaceConfigFingerprintValue(beforeComment)).toEqual(
      buildTaskSessionWorkspaceConfigFingerprintValue(afterComment),
    );
  });

  it("still fingerprints concrete workspace settings", () => {
    expect(buildTaskSessionWorkspaceConfigFingerprintValue(stableWorkspaceConfig)).not.toEqual(
      buildTaskSessionWorkspaceConfigFingerprintValue({
        ...stableWorkspaceConfig,
        issueSettings: { branchName: "fix/TWX-1368-v2" },
      }),
    );
  });

  it.each([
    ["raw issue policy", {
      issueExecutionPolicy: {
        authorizationPolicy: { trustPreset: "low_trust_review" },
      },
    }],
    ["resolved trust", {
      trustPreset: {
        kind: "low_trust_review",
        preset: "low_trust_review",
        boundary: { companyId: "company-1", projectIds: ["project-1"] },
        sourcePresets: { issue: "low_trust_review" },
      },
    }],
  ])("fingerprints %s changes", (_label, changedPolicy) => {
    expect(buildTaskSessionWorkspaceConfigFingerprintValue(stableWorkspaceConfig)).not.toEqual(
      buildTaskSessionWorkspaceConfigFingerprintValue({
        ...stableWorkspaceConfig,
        ...changedPolicy,
      }),
    );
  });

  it("resets session freshness when the resolved trust policy changes", async () => {
    const before = await buildEffectiveRunSessionConfigMetadata({
      adapterType: "codex_local",
      effectiveAdapterConfig: { model: "gpt-5.6-sol" },
      agentRuntimeConfig: {},
      modelProfile: null,
      issueOverrides: null,
      workspaceConfig: buildTaskSessionWorkspaceConfigFingerprintValue(stableWorkspaceConfig),
      environment: null,
      environmentEnv: null,
      projectEnv: null,
      routineEnv: null,
      runtimeSkills: [],
    });
    const after = await buildEffectiveRunSessionConfigMetadata({
      adapterType: "codex_local",
      effectiveAdapterConfig: { model: "gpt-5.6-sol" },
      agentRuntimeConfig: {},
      modelProfile: null,
      issueOverrides: null,
      workspaceConfig: buildTaskSessionWorkspaceConfigFingerprintValue({
        ...stableWorkspaceConfig,
        issueExecutionPolicy: {
          authorizationPolicy: { trustPreset: "low_trust_review" },
        },
        trustPreset: {
          kind: "low_trust_review",
          preset: "low_trust_review",
          boundary: { companyId: "company-1", projectIds: ["project-1"] },
          sourcePresets: { issue: "low_trust_review" },
        },
      }),
      environment: null,
      environmentEnv: null,
      projectEnv: null,
      routineEnv: null,
      runtimeSkills: [],
    });

    const decision = resolveTaskSessionConfigFreshness({
      hasTaskSession: true,
      configuredModel: "gpt-5.6-sol",
      taskSessionParams: {
        __paperclipConfiguredModel: "gpt-5.6-sol",
        __paperclipConfigFingerprint: before.fingerprint,
        __paperclipConfigFingerprintVersion: before.version,
        __paperclipConfigCategories: before.categories,
        __paperclipConfigCategoryFingerprints: before.categoryFingerprints,
      },
      configMetadata: after,
    });

    expect(decision.reset).toBe(true);
    expect(decision.changedCategories).toContain("workspaceConfig");
    expect(decision.reasons).toContain("effective run configuration changed: workspace config");
  });

  it.each([
    ["project identity", { projectId: "project-2" }],
    ["project workspace identity", { projectWorkspaceId: "project-workspace-2" }],
    ["execution workspace identity", { executionWorkspaceId: "execution-workspace-2" }],
    ["issue work mode", { issueWorkMode: "planning" }],
  ])("fingerprints %s changes", (_label, changedIdentity) => {
    expect(buildTaskSessionWorkspaceConfigFingerprintValue(stableWorkspaceConfig)).not.toEqual(
      buildTaskSessionWorkspaceConfigFingerprintValue({
        ...stableWorkspaceConfig,
        ...changedIdentity,
      }),
    );
  });
});

describe("TWX master-runtime failover pins the cheap lane of the target runtime", () => {
  it("codex→claude failover runs on claude-sonnet-5 medium, not the fable-5 adapter default", () => {
    const coerced = coerceMasterRuntimeFallbackConfig({
      sourceAdapterType: "codex_local",
      targetAdapterType: "claude_local",
      config: { cwd: "/repo", model: "gpt-5.6-sol", modelReasoningEffort: "high" },
    });
    expect(coerced).toEqual({
      cwd: "/repo",
      model: "claude-sonnet-5",
      effort: "medium",
    });
  });

  it("claude→codex failover runs on gpt-5.6-terra medium", () => {
    const coerced = coerceMasterRuntimeFallbackConfig({
      sourceAdapterType: "claude_local",
      targetAdapterType: "codex_local",
      config: { cwd: "/repo", model: "claude-fable-5", effort: "high" },
    });
    expect(coerced).toEqual({
      cwd: "/repo",
      model: "gpt-5.6-terra",
      modelReasoningEffort: "medium",
    });
  });

  it("same-runtime resolution keeps the agent config untouched", () => {
    const config = { cwd: "/repo", model: "claude-fable-5", effort: "high" };
    expect(coerceMasterRuntimeFallbackConfig({
      sourceAdapterType: "claude_local",
      targetAdapterType: "claude_local",
      config,
    })).toBe(config);
  });
});

// TWX-1830 merge tripwire: the 2026-07-13 upstream merge silently resolved the
// freshness call site back to `sessionCodec.deserialize(...)`, stripping the
// __paperclip* fingerprint metadata again (fp-missing 0% → 73-83% within one
// restart). The pure-function tests above cannot catch a call-site revert, so
// this test pins the source of heartbeat.ts itself: the freshness decision must
// be fed RAW persisted params, never codec-decoded ones.
describe("TWX-1830 call-site tripwire: freshness reads raw persisted params", () => {
  it("resolveTaskSessionConfigFreshness is called with taskSessionRawParams built without a codec", async () => {
    const { readFile } = await import("node:fs/promises");
    const source = await readFile(
      new URL("../services/heartbeat.ts", import.meta.url),
      "utf8",
    );

    // The raw variable must exist and be built straight from the persisted row.
    expect(source).toMatch(
      /const taskSessionRawParams = normalizeSessionParams\(taskSession\?\.sessionParamsJson \?\? null\)/,
    );
    // The freshness input must be the raw params.
    expect(source).toMatch(/taskSessionParams:\s*taskSessionRawParams/);
    // The regressed shape must not come back: no codec-decoded variable feeding
    // the freshness decision.
    expect(source).not.toMatch(/taskSessionParams:\s*taskSessionDecodedParams/);
  });
});

// TWX-1928 merge tripwire: the same 2026-07-13 upstream merge also resolved the
// session-metadata call site back to an inline workspaceConfig object carrying
// issueConfigRevisionAt/projectConfigRevisionAt (issue/project updatedAt). Every
// automation comment bumps issue.updatedAt, so each routine fire changed the
// workspaceConfig fingerprint and reset the session (automation reuse 27-35% →
// 3.4%). The pure-function tests above pass even when the call site bypasses the
// helper, so pin the source: the session metadata must build workspaceConfig via
// buildTaskSessionWorkspaceConfigFingerprintValue and never fingerprint broad
// updatedAt churn.
describe("TWX-1928 call-site tripwire: session workspaceConfig uses the stable helper", () => {
  it("buildEffectiveRunSessionConfigMetadata receives workspaceConfig from the helper, without updatedAt fields", async () => {
    const { readFile } = await import("node:fs/promises");
    const source = await readFile(
      new URL("../services/heartbeat.ts", import.meta.url),
      "utf8",
    );

    expect(source).toMatch(/workspaceConfig:\s*buildTaskSessionWorkspaceConfigFingerprintValue\(\{/);
    // The volatile timestamps must not feed any fingerprint input.
    expect(source).not.toMatch(/issueConfigRevisionAt/);
    expect(source).not.toMatch(/projectConfigRevisionAt/);
  });
});
