import { describe, expect, it } from "vitest";
import {
  classifyIssueLivenessPrimitive,
  type IssueLivenessPrimitiveSignals,
} from "./issue-liveness-primitive.js";

const NO_SIGNALS: IssueLivenessPrimitiveSignals = {
  activeRoutine: null,
  hasPersistedMonitor: false,
  hasActiveRun: false,
  hasPendingWake: false,
  hasLiveBlocker: false,
  hasExecutionParticipant: false,
  activeRecoveryAction: null,
};

describe("classifyIssueLivenessPrimitive", () => {
  it("returns none with an actionable detail when no primitive owns the issue", () => {
    const result = classifyIssueLivenessPrimitive(NO_SIGNALS);
    expect(result.type).toBe("none");
    expect(result.detail.length).toBeGreaterThan(0);
  });

  it("prefers an active routine over every other signal", () => {
    const result = classifyIssueLivenessPrimitive({
      ...NO_SIGNALS,
      activeRoutine: { routineId: "routine-1" },
      hasPersistedMonitor: true,
      hasActiveRun: true,
      hasPendingWake: true,
      hasLiveBlocker: true,
      hasExecutionParticipant: true,
      activeRecoveryAction: { id: "recovery-1" },
    });
    expect(result).toEqual({
      type: "routine",
      detail: "Active routine routine-1 owns this issue's next fire.",
      routineId: "routine-1",
    });
  });

  it("falls through to monitor when there is no active routine", () => {
    const result = classifyIssueLivenessPrimitive({
      ...NO_SIGNALS,
      hasPersistedMonitor: true,
      hasActiveRun: true,
      hasPendingWake: true,
      hasLiveBlocker: true,
      hasExecutionParticipant: true,
      activeRecoveryAction: { id: "recovery-1" },
    });
    expect(result.type).toBe("monitor");
  });

  it("falls through to run when there is no routine or monitor", () => {
    const result = classifyIssueLivenessPrimitive({
      ...NO_SIGNALS,
      hasActiveRun: true,
      hasPendingWake: true,
      hasLiveBlocker: true,
      hasExecutionParticipant: true,
      activeRecoveryAction: { id: "recovery-1" },
    });
    expect(result.type).toBe("run");
  });

  it("falls through to wake, then blocker, then participant, in order", () => {
    expect(
      classifyIssueLivenessPrimitive({
        ...NO_SIGNALS,
        hasPendingWake: true,
        hasLiveBlocker: true,
        hasExecutionParticipant: true,
        activeRecoveryAction: { id: "recovery-1" },
      }).type,
    ).toBe("wake");

    expect(
      classifyIssueLivenessPrimitive({
        ...NO_SIGNALS,
        hasLiveBlocker: true,
        hasExecutionParticipant: true,
        activeRecoveryAction: { id: "recovery-1" },
      }).type,
    ).toBe("blocker");

    expect(
      classifyIssueLivenessPrimitive({
        ...NO_SIGNALS,
        hasExecutionParticipant: true,
        activeRecoveryAction: { id: "recovery-1" },
      }).type,
    ).toBe("participant");
  });

  it("reports recovery_action only when nothing else establishes liveness", () => {
    const result = classifyIssueLivenessPrimitive({
      ...NO_SIGNALS,
      activeRecoveryAction: { id: "recovery-1" },
    });
    expect(result).toEqual({
      type: "recovery_action",
      detail:
        "No durable continuation was found; an active recovery action is currently correcting this issue's liveness gap.",
      recoveryActionId: "recovery-1",
    });
  });
});
