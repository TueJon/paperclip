export interface SessionCompactionPolicy {
  enabled: boolean;
  maxSessionRuns: number;
  maxRawInputTokens: number;
  maxCachedInputTokens: number;
  maxSessionAgeHours: number;
}

/**
 * Shape adapters and external plugins may declare. `maxCachedInputTokens` was added after
 * the plugin API shipped, so it stays optional here and is filled in during resolution.
 */
export type SessionCompactionPolicyInput = Omit<SessionCompactionPolicy, "maxCachedInputTokens"> &
  Partial<Pick<SessionCompactionPolicy, "maxCachedInputTokens">>;

export type NativeContextManagement = "confirmed" | "likely" | "unknown" | "none";

export interface AdapterSessionManagement {
  supportsSessionResume: boolean;
  nativeContextManagement: NativeContextManagement;
  defaultSessionCompaction: SessionCompactionPolicyInput;
}

export interface ResolvedSessionCompactionPolicy {
  policy: SessionCompactionPolicy;
  adapterSessionManagement: AdapterSessionManagement | null;
  explicitOverride: Partial<SessionCompactionPolicy>;
  source: "adapter_default" | "agent_override" | "legacy_fallback";
}

/**
 * Upper bound on the input a single session may pull before Paperclip forces a fresh one.
 * Applied to both the raw and the cached input channel because adapters disagree on where
 * resumed context lands: Codex reports it as `inputTokens`, Claude as cache reads. Bounding
 * only one channel leaves the other unbounded.
 *
 * Sized from the TWX run sample behind TWX-2348: p50 0.6M, p90 3.8M, p99 10.4M cached input
 * per session, worst observed 72.8M. A 20M ceiling sits above p99 in every measured lane, so
 * it only truncates the pathological tail and leaves productive continuation chains alone.
 */
export const SESSION_INPUT_TOKEN_CEILING = 20_000_000;

const DEFAULT_SESSION_COMPACTION_POLICY: SessionCompactionPolicy = {
  enabled: true,
  maxSessionRuns: 200,
  maxRawInputTokens: 2_000_000,
  maxCachedInputTokens: SESSION_INPUT_TOKEN_CEILING,
  maxSessionAgeHours: 72,
};

/**
 * Adapters with native context management keep unlimited runs and age — they compact their
 * own conversation, and rotating a productive chain on a run count would throw away context
 * Paperclip cannot rebuild. They still get the token ceiling as a safety net, because native
 * compaction bounds a single prompt, not how much input a long-lived session accumulates.
 */
export const ADAPTER_MANAGED_SESSION_POLICY: SessionCompactionPolicy = {
  enabled: true,
  maxSessionRuns: 0,
  maxRawInputTokens: SESSION_INPUT_TOKEN_CEILING,
  maxCachedInputTokens: SESSION_INPUT_TOKEN_CEILING,
  maxSessionAgeHours: 0,
};

export const LEGACY_SESSIONED_ADAPTER_TYPES = new Set([
  "claude_local",
  "codex_local",
  "cursor_cloud",
  "cursor",
  "gemini_local",
  "hermes_local",
  "opencode_local",
  "pi_local",
]);

export const ADAPTER_SESSION_MANAGEMENT: Record<string, AdapterSessionManagement> = {
  claude_local: {
    supportsSessionResume: true,
    nativeContextManagement: "confirmed",
    defaultSessionCompaction: ADAPTER_MANAGED_SESSION_POLICY,
  },
  codex_local: {
    supportsSessionResume: true,
    nativeContextManagement: "confirmed",
    defaultSessionCompaction: ADAPTER_MANAGED_SESSION_POLICY,
  },
  cursor_cloud: {
    supportsSessionResume: true,
    nativeContextManagement: "unknown",
    defaultSessionCompaction: DEFAULT_SESSION_COMPACTION_POLICY,
  },
  cursor: {
    supportsSessionResume: true,
    nativeContextManagement: "unknown",
    defaultSessionCompaction: DEFAULT_SESSION_COMPACTION_POLICY,
  },
  gemini_local: {
    supportsSessionResume: true,
    nativeContextManagement: "unknown",
    defaultSessionCompaction: DEFAULT_SESSION_COMPACTION_POLICY,
  },
  opencode_local: {
    supportsSessionResume: true,
    nativeContextManagement: "unknown",
    defaultSessionCompaction: DEFAULT_SESSION_COMPACTION_POLICY,
  },
  pi_local: {
    supportsSessionResume: true,
    nativeContextManagement: "unknown",
    defaultSessionCompaction: DEFAULT_SESSION_COMPACTION_POLICY,
  },
  hermes_local: {
    supportsSessionResume: true,
    nativeContextManagement: "confirmed",
    defaultSessionCompaction: ADAPTER_MANAGED_SESSION_POLICY,
  },
  // Must stay in sync with the adapter module's own `sessionManagement` declaration
  // (packages/adapters/hermes/src/gateway/index.ts). Rotation resolves the policy from this
  // map by adapter type, not from the registered module, so an adapter that is missing here
  // falls through to LEGACY_SESSIONED_ADAPTER_TYPES and resolves to `enabled: false`.
  hermes_gateway: {
    supportsSessionResume: true,
    nativeContextManagement: "confirmed",
    defaultSessionCompaction: ADAPTER_MANAGED_SESSION_POLICY,
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
    return undefined;
  }
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no" || normalized === "off") {
    return false;
  }
  return undefined;
}

function readNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.floor(value));
  }
  if (typeof value !== "string") return undefined;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : undefined;
}

export function getAdapterSessionManagement(adapterType: string | null | undefined): AdapterSessionManagement | null {
  if (!adapterType) return null;
  return ADAPTER_SESSION_MANAGEMENT[adapterType] ?? null;
}

export function readSessionCompactionOverride(runtimeConfig: unknown): Partial<SessionCompactionPolicy> {
  const runtime = isRecord(runtimeConfig) ? runtimeConfig : {};
  const heartbeat = isRecord(runtime.heartbeat) ? runtime.heartbeat : {};
  const compaction = isRecord(
    heartbeat.sessionCompaction ?? heartbeat.sessionRotation ?? runtime.sessionCompaction,
  )
    ? (heartbeat.sessionCompaction ?? heartbeat.sessionRotation ?? runtime.sessionCompaction) as Record<string, unknown>
    : {};

  const explicit: Partial<SessionCompactionPolicy> = {};
  const enabled = readBoolean(compaction.enabled);
  const maxSessionRuns = readNumber(compaction.maxSessionRuns);
  const maxRawInputTokens = readNumber(compaction.maxRawInputTokens);
  const maxCachedInputTokens = readNumber(compaction.maxCachedInputTokens);
  const maxSessionAgeHours = readNumber(compaction.maxSessionAgeHours);

  if (enabled !== undefined) explicit.enabled = enabled;
  if (maxSessionRuns !== undefined) explicit.maxSessionRuns = maxSessionRuns;
  if (maxRawInputTokens !== undefined) explicit.maxRawInputTokens = maxRawInputTokens;
  if (maxCachedInputTokens !== undefined) explicit.maxCachedInputTokens = maxCachedInputTokens;
  if (maxSessionAgeHours !== undefined) explicit.maxSessionAgeHours = maxSessionAgeHours;

  return explicit;
}

export function resolveSessionCompactionPolicy(
  adapterType: string | null | undefined,
  runtimeConfig: unknown,
): ResolvedSessionCompactionPolicy {
  const adapterSessionManagement = getAdapterSessionManagement(adapterType);
  const explicitOverride = readSessionCompactionOverride(runtimeConfig);
  const hasExplicitOverride = Object.keys(explicitOverride).length > 0;
  const fallbackEnabled = Boolean(adapterType && LEGACY_SESSIONED_ADAPTER_TYPES.has(adapterType));
  const basePolicy = adapterSessionManagement?.defaultSessionCompaction ?? {
    ...DEFAULT_SESSION_COMPACTION_POLICY,
    enabled: fallbackEnabled,
  };

  return {
    policy: {
      enabled: explicitOverride.enabled ?? basePolicy.enabled,
      maxSessionRuns: explicitOverride.maxSessionRuns ?? basePolicy.maxSessionRuns,
      maxRawInputTokens: explicitOverride.maxRawInputTokens ?? basePolicy.maxRawInputTokens,
      maxCachedInputTokens:
        explicitOverride.maxCachedInputTokens ?? basePolicy.maxCachedInputTokens ?? 0,
      maxSessionAgeHours: explicitOverride.maxSessionAgeHours ?? basePolicy.maxSessionAgeHours,
    },
    adapterSessionManagement,
    explicitOverride,
    source: hasExplicitOverride
      ? "agent_override"
      : adapterSessionManagement
        ? "adapter_default"
        : "legacy_fallback",
  };
}

export interface SessionRotationSignals {
  /** Runs already recorded against the session, including the one that just finished. */
  runCount: number;
  /** Latest run's raw usage totals, or null when the adapter reported none. */
  latestRawUsage: { inputTokens: number; cachedInputTokens: number } | null;
  sessionAgeHours: number;
}

function formatTokenCount(value: number) {
  return value.toLocaleString("en-US");
}

/**
 * Decides whether a session has outgrown its policy, returning the human-readable reason
 * recorded on the run (or null to keep resuming). Pure so the thresholds stay testable
 * without a database.
 */
export function resolveSessionRotationReason(
  policy: SessionCompactionPolicy,
  signals: SessionRotationSignals,
): string | null {
  if (!policy.enabled || !hasSessionCompactionThresholds(policy)) return null;

  const { runCount, latestRawUsage, sessionAgeHours } = signals;

  if (policy.maxSessionRuns > 0 && runCount > policy.maxSessionRuns) {
    return `session exceeded ${policy.maxSessionRuns} runs`;
  }
  if (
    policy.maxRawInputTokens > 0 &&
    latestRawUsage &&
    latestRawUsage.inputTokens >= policy.maxRawInputTokens
  ) {
    return (
      `session raw input reached ${formatTokenCount(latestRawUsage.inputTokens)} tokens ` +
      `(threshold ${formatTokenCount(policy.maxRawInputTokens)})`
    );
  }
  if (
    policy.maxCachedInputTokens > 0 &&
    latestRawUsage &&
    latestRawUsage.cachedInputTokens >= policy.maxCachedInputTokens
  ) {
    return (
      `session cached input reached ${formatTokenCount(latestRawUsage.cachedInputTokens)} tokens ` +
      `(threshold ${formatTokenCount(policy.maxCachedInputTokens)})`
    );
  }
  if (policy.maxSessionAgeHours > 0 && sessionAgeHours >= policy.maxSessionAgeHours) {
    return `session age reached ${Math.floor(sessionAgeHours)} hours`;
  }

  return null;
}

export function hasSessionCompactionThresholds(policy: Pick<
  SessionCompactionPolicy,
  "maxSessionRuns" | "maxRawInputTokens" | "maxCachedInputTokens" | "maxSessionAgeHours"
>) {
  return (
    policy.maxSessionRuns > 0 ||
    policy.maxRawInputTokens > 0 ||
    policy.maxCachedInputTokens > 0 ||
    policy.maxSessionAgeHours > 0
  );
}
