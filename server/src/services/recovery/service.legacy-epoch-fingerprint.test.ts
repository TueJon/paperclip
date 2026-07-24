import { describe, expect, it } from "vitest";
import { buildIssueLivenessEpochFingerprint } from "./successful-run-handoff.js";
import { readLegacyLivenessEpochFingerprintEpoch } from "./service.js";

// TWB-5000 R7: runs persisted before the M1 typing split stored
// contextSnapshot.livenessEpoch as the composite
// `${issueId}:${epoch}:${causeCode}` string instead of the raw integer.
// strandedRecoveryActionFingerprint must recover the same epoch from that
// legacy form so the source-scoped recovery fingerprint stays stable across
// the deploy boundary, instead of silently falling through to a different
// fingerprint (a one-time duplicate-recovery-action window).
describe("readLegacyLivenessEpochFingerprintEpoch", () => {
  it("recovers the epoch from the legacy composite fingerprint string", () => {
    const legacy = buildIssueLivenessEpochFingerprint({
      issueId: "11111111-1111-1111-1111-111111111111",
      livenessEpoch: 7,
      causeCode: "successful_run_missing_issue_disposition",
    });
    expect(legacy).toBe("11111111-1111-1111-1111-111111111111:7:successful_run_missing_issue_disposition");
    expect(readLegacyLivenessEpochFingerprintEpoch(legacy)).toBe(7);
  });

  it("returns null for the post-fix raw integer form", () => {
    // The raw integer is handled by readInteger directly, not this legacy
    // parser — confirm the parser does not misfire on it.
    expect(readLegacyLivenessEpochFingerprintEpoch(7)).toBeNull();
  });

  it("returns null for non-string and malformed values", () => {
    expect(readLegacyLivenessEpochFingerprintEpoch(null)).toBeNull();
    expect(readLegacyLivenessEpochFingerprintEpoch(undefined)).toBeNull();
    expect(readLegacyLivenessEpochFingerprintEpoch("not-a-fingerprint")).toBeNull();
    expect(readLegacyLivenessEpochFingerprintEpoch("issue-id:not-a-number:cause")).toBeNull();
    expect(readLegacyLivenessEpochFingerprintEpoch("issue-id:cause")).toBeNull();
  });
});
