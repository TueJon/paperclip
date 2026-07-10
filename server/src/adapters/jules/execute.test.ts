import { describe, expect, it } from "vitest";
import { mapBridgeOutcome, type BridgeProcResult } from "./execute.js";

const proc = (over: Partial<BridgeProcResult>): BridgeProcResult => ({
  stdout: "",
  stderr: "",
  exitCode: 0,
  signal: null,
  timedOut: false,
  ...over,
});

const runResult = (state: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    sessionId: "abc123",
    url: "https://jules.google.com/session/abc123",
    state,
    ...extra,
  });

describe("jules adapter mapBridgeOutcome", () => {
  it("maps COMPLETED with a PR to a successful run and surfaces the PR link", () => {
    const stdout = runResult("COMPLETED", {
      pullRequestUrl: "https://github.com/org/repo/pull/7",
      outputs: [{ pullRequest: { url: "https://github.com/org/repo/pull/7" } }],
    });
    const res = mapBridgeOutcome(proc({ stdout, exitCode: 0 }), 1800);
    expect(res.exitCode).toBe(0);
    expect(res.sessionId).toBe("abc123");
    expect(res.resultJson).toMatchObject({
      state: "COMPLETED",
      pullRequestUrl: "https://github.com/org/repo/pull/7",
      sessionUrl: "https://jules.google.com/session/abc123",
    });
    expect(res.summary).toContain("https://github.com/org/repo/pull/7");
  });

  it("maps AWAITING_PLAN_APPROVAL (bridge exit 3) to a needs-attention run with the session link", () => {
    // On a plan pause the bridge prints the raw session (id/name, no sessionId) and exits 3.
    const stdout = JSON.stringify({
      name: "sessions/xyz789",
      id: "xyz789",
      url: "https://jules.google.com/session/xyz789",
      state: "AWAITING_PLAN_APPROVAL",
      outputs: [],
    });
    const res = mapBridgeOutcome(proc({ stdout, exitCode: 3 }), 1800);
    expect(res.exitCode).toBe(3);
    expect(res.sessionId).toBe("xyz789");
    expect(res.errorMessage).toContain("awaiting plan approval");
    expect(res.resultJson).toMatchObject({ state: "AWAITING_PLAN_APPROVAL", pullRequestUrl: null });
  });

  it("maps a FAILED session to a non-zero run", () => {
    const res = mapBridgeOutcome(proc({ stdout: runResult("FAILED"), exitCode: 0 }), 1800);
    expect(res.exitCode).not.toBe(0);
    expect(res.errorMessage).toContain("FAILED");
  });

  it("maps a bridge auth error (exit 2) to a clear message", () => {
    const res = mapBridgeOutcome(proc({ stdout: "", stderr: "auth failed", exitCode: 2 }), 1800);
    expect(res.exitCode).toBe(2);
    expect(res.errorMessage).toContain("auth/config");
  });

  it("maps a timeout to a timedOut run", () => {
    const res = mapBridgeOutcome(proc({ timedOut: true, exitCode: null }), 900);
    expect(res.timedOut).toBe(true);
    expect(res.errorMessage).toContain("timed out after 900s");
  });

  it("tolerates noisy stdout by extracting the last JSON object", () => {
    const stdout = `[jules-bridge] created session abc123\n${runResult("COMPLETED", {
      pullRequestUrl: "https://github.com/org/repo/pull/9",
    })}`;
    const res = mapBridgeOutcome(proc({ stdout, exitCode: 0 }), 1800);
    expect(res.exitCode).toBe(0);
    expect(res.resultJson).toMatchObject({ pullRequestUrl: "https://github.com/org/repo/pull/9" });
  });
});
