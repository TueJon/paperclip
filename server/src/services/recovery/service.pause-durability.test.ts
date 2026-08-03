import { describe, expect, it } from "vitest";
import {
  classifyContinuationFailure,
  continuationRecoveryBackoffMs,
  summarizeContinuationRetriesForEpoch,
} from "./service.js";

const run = (errorCode: string | null) =>
  ({ errorCode } as unknown as Parameters<typeof classifyContinuationFailure>[0]);

describe("pause durability: continuation retry classification", () => {
  it("agent_paused is retryable so work resumes (Option A: Resume Continues Work)", () => {
    // Pause still emits errorCode agent_paused for observability, but it is NOT
    // non-retryable. On resume the agent becomes invokable again and this classifies
    // as default/retryable, so the continuation re-enqueues and the issue continues
    // rather than escalating to blocked. Durability is guaranteed separately by the
    // execution-start guard (Change B), not by this classification.
    const c = classifyContinuationFailure(run("agent_paused"));
    expect(c.kind).toBe("default");
    expect(c.maxAttempts).toBeGreaterThan(0);
  });

  it("agent_not_invokable (execution-start abort) is non-retryable", () => {
    expect(classifyContinuationFailure(run("agent_not_invokable")).kind).toBe("non_retryable");
  });

  it("timed_out (timeout) still retries as transient infra", () => {
    const c = classifyContinuationFailure(run("timeout"));
    expect(c.kind).toBe("transient_infra");
    expect(c.maxAttempts).toBe(4);
  });

  it("codex harness crashes retry as transient infra", () => {
    const c = classifyContinuationFailure(run("codex_harness_crash"));
    expect(c.kind).toBe("transient_infra");
    expect(c.maxAttempts).toBeGreaterThan(0);
  });

  it("generic cancelled (non-pause cancellation) is NOT non-retryable", () => {
    // non-pause cancellations (the internal invokability cancel and budget pause) keep errorCode "cancelled" -> default branch
    expect(classifyContinuationFailure(run("cancelled")).kind).toBe("default");
  });

  it("genuine failure with no/unknown code retries via default branch", () => {
    expect(classifyContinuationFailure(run(null)).kind).toBe("default");
    expect(classifyContinuationFailure(run("some_adapter_error")).kind).toBe("default");
  });

  it("caps retryable-epoch backoff at one, five, then fifteen minutes", () => {
    expect(continuationRecoveryBackoffMs(1)).toBe(60_000);
    expect(continuationRecoveryBackoffMs(2)).toBe(5 * 60_000);
    expect(continuationRecoveryBackoffMs(3)).toBe(15 * 60_000);
    expect(continuationRecoveryBackoffMs(99)).toBe(15 * 60_000);
  });

  it("counts retries only inside the current durable epoch", () => {
    const failed = (livenessEpoch: number) => ({
      status: "failed",
      errorCode: "timeout",
      contextSnapshot: { retryReason: "issue_continuation_needed", livenessEpoch },
      finishedAt: new Date("2026-07-24T18:00:00.000Z"),
    });
    expect(summarizeContinuationRetriesForEpoch(
      [failed(8), failed(8), failed(7), failed(7)],
      { errorCode: "timeout", livenessEpoch: 8 },
    ).consecutive).toBe(2);
    expect(summarizeContinuationRetriesForEpoch(
      [failed(9), failed(8), failed(8)],
      { errorCode: "timeout", livenessEpoch: 9 },
    ).consecutive).toBe(1);
  });

  it("counts legacy retries without epoch metadata only in the initial epoch", () => {
    const legacyFailure = {
      status: "failed",
      errorCode: "timeout",
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      finishedAt: new Date("2026-07-24T18:00:00.000Z"),
    };

    expect(summarizeContinuationRetriesForEpoch(
      [legacyFailure],
      { errorCode: "timeout", livenessEpoch: 0 },
    ).consecutive).toBe(1);
    expect(summarizeContinuationRetriesForEpoch(
      [legacyFailure],
      { errorCode: "timeout", livenessEpoch: 1 },
    ).consecutive).toBe(0);
  });
});
