import { describe, expect, it } from "vitest";
import { issueActionPathMutationAdvancesLivenessEpoch } from "./issue-liveness-epoch.js";

describe("issue liveness epochs", () => {
  const stateA = {
    status: "in_progress",
    assigneeAgentId: "agent-1",
    assigneeUserId: null,
    executionPolicy: { mode: "bounded", stages: ["build", "review"] },
    monitorAttemptCount: 0,
  };

  it("does not advance for recovery observations or run-lock churn", () => {
    expect(issueActionPathMutationAdvancesLivenessEpoch(stateA, {
      status: "in_progress",
    })).toBe(false);
    expect(issueActionPathMutationAdvancesLivenessEpoch(stateA, {
      checkoutRunId: "new-run-id",
      updatedAt: new Date(),
    } as never)).toBe(false);
  });

  it("advances for semantic mutations, including ordered policy changes", () => {
    expect(issueActionPathMutationAdvancesLivenessEpoch(stateA, {
      executionPolicy: { mode: "bounded", stages: ["review", "build"] },
    })).toBe(true);
    expect(issueActionPathMutationAdvancesLivenessEpoch(stateA, {
      assigneeAgentId: "agent-2",
    })).toBe(true);
  });

  it("keeps A → B → A as two distinct durable epoch advances", () => {
    const stateB = { ...stateA, assigneeAgentId: "agent-2" };
    expect(issueActionPathMutationAdvancesLivenessEpoch(stateA, stateB)).toBe(true);
    expect(issueActionPathMutationAdvancesLivenessEpoch(stateB, stateA)).toBe(true);
  });
});
