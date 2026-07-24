import type { IssueLivenessPrimitive } from "@paperclipai/shared";

// TWB-4849 (Phase 4A of TWB-4753): classify which durable Paperclip primitive
// currently satisfies liveness for an issue.
//
// This is intentionally a pure function over already-resolved signals -- it
// does not query the database itself. Callers gather each signal from the
// existing, already-reviewed detection paths (the Phase 2 routine-continuation
// predicate, persisted monitor fields, pending wakeup requests, first-class
// blockers, execution-state participants, and the active recovery action) and
// pass them in. Keeping this pure makes the priority order independently
// testable without a database and avoids re-implementing detection logic that
// TWB-4753 Phases 1-3 already own.
//
// Priority mirrors the plan's ordering: an active routine is the strongest
// signal (it is what TWB-4738 needed and the regression missed), and a bare
// recovery action -- the system already reacting to a liveness gap -- is the
// weakest "this is fine" signal, checked last before "none".
export interface IssueLivenessPrimitiveSignals {
  activeRoutine: { routineId: string } | null;
  hasPersistedMonitor: boolean;
  hasActiveRun: boolean;
  hasPendingWake: boolean;
  hasLiveBlocker: boolean;
  hasExecutionParticipant: boolean;
  activeRecoveryAction: { id: string } | null;
}

export const ISSUE_LIVENESS_PRIMITIVE_NONE_DETAIL =
  "No durable Paperclip primitive (routine, monitor, run, wake, blocker, or participant) currently owns this issue's next check.";

// Fixed product-contract explanation for why external-process evidence (a
// PID, a log tail, a detached shell watcher) never counts as liveness on its
// own. Kept as a named constant so `evidenceOnlyReason` on IssueRecoveryAction
// and any future surface state exactly the same policy text. See TWB-4753's
// plan document, "Product contract".
export const EXTERNAL_PROCESS_EVIDENCE_ONLY_REASON =
  "A detached PID, log file, or shell watcher is evidence that work may be happening, not a durable Paperclip owner for the next check. " +
  "Liveness requires an active routine execution, a persisted monitor/scheduled wake, a live run, a pending agent wake, a first-class blocker, " +
  "or an execution participant -- not external-process observation alone.";

export function classifyIssueLivenessPrimitive(
  signals: IssueLivenessPrimitiveSignals,
): IssueLivenessPrimitive {
  if (signals.activeRoutine) {
    return {
      type: "routine",
      detail: `Active routine ${signals.activeRoutine.routineId} owns this issue's next fire.`,
      routineId: signals.activeRoutine.routineId,
    };
  }
  if (signals.hasPersistedMonitor) {
    return {
      type: "monitor",
      detail: "A persisted monitor has a scheduled next check for this issue.",
    };
  }
  if (signals.hasActiveRun) {
    return {
      type: "run",
      detail: "A heartbeat run is currently active for this issue's assignee.",
    };
  }
  if (signals.hasPendingWake) {
    return {
      type: "wake",
      detail: "A queued or claimed agent wake targets this issue.",
    };
  }
  if (signals.hasLiveBlocker) {
    return {
      type: "blocker",
      detail: "This issue is waiting on a first-class blocker; resolving it resumes the dependent automatically.",
    };
  }
  if (signals.hasExecutionParticipant) {
    return {
      type: "participant",
      detail: "An execution-policy stage participant is the next actor on this issue.",
    };
  }
  if (signals.activeRecoveryAction) {
    return {
      type: "recovery_action",
      detail: "No durable continuation was found; an active recovery action is currently correcting this issue's liveness gap.",
      recoveryActionId: signals.activeRecoveryAction.id,
    };
  }
  return {
    type: "none",
    detail: ISSUE_LIVENESS_PRIMITIVE_NONE_DETAIL,
  };
}
