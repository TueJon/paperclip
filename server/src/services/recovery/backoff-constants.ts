// Shared recovery backoff constants. Split out from `service.ts` so read-model
// code (e.g. `issue-recovery-actions.ts`, which `service.ts` imports) can reuse
// the same numbers without creating an import cycle.

export const CONTINUATION_RECOVERY_TRANSIENT_BASE_BACKOFF_MS = 60_000;
export const CONTINUATION_RECOVERY_TRANSIENT_BACKOFF_STEPS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
export const PROVIDER_QUOTA_RECOVERY_DEFAULT_BACKOFF_MS = 60 * 60 * 1000;

export function continuationRecoveryBackoffMs(attempt: number) {
  const normalizedAttempt = Math.max(1, Math.trunc(attempt));
  return CONTINUATION_RECOVERY_TRANSIENT_BACKOFF_STEPS_MS[
    Math.min(normalizedAttempt - 1, CONTINUATION_RECOVERY_TRANSIENT_BACKOFF_STEPS_MS.length - 1)
  ] ?? CONTINUATION_RECOVERY_TRANSIENT_BACKOFF_STEPS_MS.at(-1)!;
}
