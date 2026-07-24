import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { routines } from "@paperclipai/db";
import type { IssueLivenessPrimitive } from "@paperclipai/shared";
import { activeRoutineContinuationWhere } from "./recovery/index.js";
import { classifyIssueLivenessPrimitive } from "./issue-liveness-primitive.js";

export type IssueLivenessPrimitiveResolverIssueRow = {
  id: string;
  companyId: string;
  originKind: string | null;
  originId: string | null;
  monitorNextCheckAt: Date | null;
  executionState: { status?: unknown; currentParticipant?: unknown } | null;
};

// TWB-4849 (Phase 4A of TWB-4753): route-facing resolver for
// `classifyIssueLivenessPrimitive`. Gathers the signals that are cheap to
// derive from data routes already fetch (monitor field, execution-state
// participant, first-class blockers, active recovery action) plus one
// additional query reusing the Phase 2 `activeRoutineContinuationWhere`
// predicate so routine detection can never drift from the recovery path it
// backs.
//
// Deliberately NOT resolved here yet: `hasActiveRun` and `hasPendingWake`.
// Both require correlating heartbeat runs / wakeup requests back to this
// issue through paths (`agents` current-run state, `agentWakeupRequests`
// JSON payload matching) that are owned by heartbeat.ts and easy to get
// subtly wrong from a read-only observability surface. Leaving them `false`
// means this resolver can only under-report "run"/"wake" (falling through to
// a weaker-but-still-correct primitive, or "none") -- never over-report a
// primitive that isn't really there. Follow-up: wire these once a shared,
// already-reviewed detection helper exists for them.
export async function resolveIssueLivenessPrimitive(
  db: Db,
  issue: IssueLivenessPrimitiveResolverIssueRow,
  signals: {
    // Must already be filtered to non-terminal, non-hidden blockers (e.g.
    // via `hasLiveBlockingIssue`/`svc.hasLiveBlocker` in issues.ts) -- this
    // resolver does not re-derive liveness from a raw relation count, so a
    // caller passing an unfiltered "blockedBy.length > 0" will over-report
    // `blocker` on issues whose blocker is actually done/cancelled/hidden
    // (TWB-4984).
    hasLiveBlocker: boolean;
    activeRecoveryAction: { id: string } | null;
  },
): Promise<IssueLivenessPrimitive> {
  const activeRoutine = await db
    .select({ id: routines.id })
    .from(routines)
    .where(
      activeRoutineContinuationWhere({
        companyId: issue.companyId,
        issueId: issue.id,
        originKind: issue.originKind,
        originId: issue.originId,
      }),
    )
    .limit(1)
    .then((rows) => rows[0] ?? null);

  return classifyIssueLivenessPrimitive({
    activeRoutine: activeRoutine ? { routineId: activeRoutine.id } : null,
    hasPersistedMonitor: Boolean(issue.monitorNextCheckAt),
    hasActiveRun: false,
    hasPendingWake: false,
    hasLiveBlocker: signals.hasLiveBlocker,
    hasExecutionParticipant: Boolean(
      issue.executionState?.status === "pending" &&
        issue.executionState.currentParticipant,
    ),
    activeRecoveryAction: signals.activeRecoveryAction,
  });
}
