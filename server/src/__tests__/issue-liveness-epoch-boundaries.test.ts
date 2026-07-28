import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  approvals,
  companies,
  createDb,
  heartbeatRuns,
  issueApprovals,
  issueComments,
  issues,
  issueThreadInteractions,
  issueTreeHoldMembers,
  issueTreeHolds,
  routines,
} from "@paperclipai/db";
import { issueService } from "../services/issues.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();

if (!embeddedPostgresSupport.supported && process.env.CI) {
  throw new Error(
    "issue-liveness-epoch-boundaries.test.ts requires embedded Postgres in CI, but it is " +
      `unavailable (${embeddedPostgresSupport.reason ?? "unknown reason"}). A silent describe.skip ` +
      "here would hide a real regression risk in the liveness-epoch triggers — fix the embedded " +
      "Postgres runtime instead of letting this suite go quiet.",
  );
}

const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("durable issue liveness epoch boundaries", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-liveness-epoch-boundaries-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function epoch(issueId: string) {
    return db
      .select({ value: issues.livenessEpoch })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]?.value);
  }

  // Every test gets its own company + issue, so assertions compare a
  // before/after delta instead of an absolute counter coupled to test order.
  async function seedIssue(overrides: Partial<typeof issues.$inferInsert> = {}) {
    const companyId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `LE${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Epoch boundary target",
      status: "in_progress",
      priority: "medium",
      assigneeUserId: "board-user",
      ...overrides,
    });
    return { companyId, issueId };
  }

  async function seedIssueInCompany(companyId: string, overrides: Partial<typeof issues.$inferInsert> = {}) {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Epoch boundary target",
      status: "in_progress",
      priority: "medium",
      assigneeUserId: "board-user",
      ...overrides,
    });
    return { companyId, issueId };
  }

  it("advances for interactions but not observation-only timestamps", async () => {
    const { companyId, issueId } = await seedIssue();
    const interactionId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "ask_user_questions",
      status: "pending",
      continuationPolicy: "wake_assignee",
      payload: { questions: [] },
    });
    expect(await epoch(issueId)).toBe(1);

    await db
      .update(issueThreadInteractions)
      .set({ updatedAt: new Date() })
      .where(eq(issueThreadInteractions.id, interactionId));
    expect(await epoch(issueId)).toBe(1);

    await db
      .update(issueThreadInteractions)
      .set({ status: "accepted", resolvedAt: new Date() })
      .where(eq(issueThreadInteractions.id, interactionId));
    expect(await epoch(issueId)).toBe(2);

    await db
      .update(issueThreadInteractions)
      .set({ targetUserId: "another-user", updatedAt: new Date() })
      .where(eq(issueThreadInteractions.id, interactionId));
    expect(await epoch(issueId)).toBe(2);
  });

  it("does not advance for issue comments or heartbeat run inserts", async () => {
    const { companyId, issueId } = await seedIssue();
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Recovery agent",
      status: "idle",
    });
    const before = await epoch(issueId);

    await db.insert(issueComments).values({
      id: randomUUID(),
      companyId,
      issueId,
      body: "Just an observation, not an action-path mutation.",
      authorAgentId: agentId,
    });
    expect(await epoch(issueId)).toBe(before);

    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "succeeded",
    });
    expect(await epoch(issueId)).toBe(before);

    await db
      .update(issues)
      .set({ updatedAt: new Date() })
      .where(eq(issues.id, issueId));
    expect(await epoch(issueId)).toBe(before);
  });

  it("scopes bumps to the mutated company and never leaks across companies", async () => {
    const target = await seedIssue();
    const other = await seedIssue();
    const before = await epoch(target.issueId);
    const otherBefore = await epoch(other.issueId);

    await db.insert(issueThreadInteractions).values({
      id: randomUUID(),
      companyId: other.companyId,
      issueId: other.issueId,
      kind: "ask_user_questions",
      status: "pending",
      continuationPolicy: "wake_assignee",
      payload: { questions: [] },
    });

    expect(await epoch(other.issueId)).toBe(otherBefore + 1);
    expect(await epoch(target.issueId)).toBe(before);
  });

  it("advances when approvals are linked, decided, and unlinked while pending", async () => {
    const { companyId, issueId } = await seedIssue();
    const approvalId = randomUUID();
    await db.insert(approvals).values({
      id: approvalId,
      companyId,
      type: "plan",
      status: "pending",
      payload: {},
    });
    await db.insert(issueApprovals).values({ companyId, issueId, approvalId });
    expect(await epoch(issueId)).toBe(1);

    await db
      .update(approvals)
      .set({ status: "approved", decidedAt: new Date() })
      .where(eq(approvals.id, approvalId));
    expect(await epoch(issueId)).toBe(2);

    // The link is now approved (not pending), so unlinking and relinking it
    // must not bump.
    await db.delete(issueApprovals).where(eq(issueApprovals.approvalId, approvalId));
    expect(await epoch(issueId)).toBe(2);
    await db.insert(issueApprovals).values({ companyId, issueId, approvalId });
    expect(await epoch(issueId)).toBe(2);
  });

  it("advances when a still-pending approval link is deleted directly", async () => {
    const { companyId, issueId } = await seedIssue();
    const approvalId = randomUUID();
    await db.insert(approvals).values({
      id: approvalId,
      companyId,
      type: "plan",
      status: "pending",
      payload: {},
    });
    await db.insert(issueApprovals).values({ companyId, issueId, approvalId });
    expect(await epoch(issueId)).toBe(1);

    // Deleting the link itself (not the approval) while it is still pending
    // must bump — this is the issue_approvals-level DELETE arm, distinct from
    // the approvals-level DELETE cascade covered below.
    await db.delete(issueApprovals).where(eq(issueApprovals.approvalId, approvalId));
    expect(await epoch(issueId)).toBe(2);
  });

  it("re-points an approval link's issue and evaluates each side's pending state independently", async () => {
    const from = await seedIssue();
    const to = await seedIssueInCompany(from.companyId);
    const approvalId = randomUUID();
    await db.insert(approvals).values({
      id: approvalId,
      companyId: from.companyId,
      type: "plan",
      status: "pending",
      payload: {},
    });
    await db.insert(issueApprovals).values({
      companyId: from.companyId,
      issueId: from.issueId,
      approvalId,
    });
    expect(await epoch(from.issueId)).toBe(1);
    expect(await epoch(to.issueId)).toBe(0);

    // Re-point the link to a different issue in the same company. The old
    // issue must bump because its (still-pending) approval is being unlinked,
    // and the new issue must bump because a pending approval is now linked to
    // it — both evaluated independently of each other.
    await db
      .update(issueApprovals)
      .set({ issueId: to.issueId })
      .where(eq(issueApprovals.approvalId, approvalId));
    expect(await epoch(from.issueId)).toBe(2);
    expect(await epoch(to.issueId)).toBe(1);
  });

  it("re-points an approval link's approval_id (issue unchanged) and evaluates each side's pending state independently (TWB-5000 R8)", async () => {
    const { companyId, issueId } = await seedIssue();
    const oldApprovalId = randomUUID();
    const newApprovalId = randomUUID();
    await db.insert(approvals).values([
      { id: oldApprovalId, companyId, type: "plan", status: "pending", payload: {} },
      { id: newApprovalId, companyId, type: "plan", status: "pending", payload: {} },
    ]);
    await db.insert(issueApprovals).values({ companyId, issueId, approvalId: oldApprovalId });
    expect(await epoch(issueId)).toBe(1);

    // Re-point the same link's approval_id (issue_id untouched) to another
    // pending approval — the OLD side must still bump for unlinking a
    // pending approval, and the NEW side must bump for linking one, both
    // against the same (unchanged) issue, so the epoch advances twice.
    await db
      .update(issueApprovals)
      .set({ approvalId: newApprovalId })
      .where(eq(issueApprovals.issueId, issueId));
    expect(await epoch(issueId)).toBe(3);

    // Re-point again to a decided (non-pending) approval. Only the OLD side
    // (unlinking the still-pending newApprovalId) should bump; the NEW side
    // must not, since the target approval is not pending.
    const decidedApprovalId = randomUUID();
    await db.insert(approvals).values({
      id: decidedApprovalId,
      companyId,
      type: "plan",
      status: "approved",
      payload: {},
      decidedAt: new Date(),
    });
    await db
      .update(issueApprovals)
      .set({ approvalId: decidedApprovalId })
      .where(eq(issueApprovals.issueId, issueId));
    expect(await epoch(issueId)).toBe(4);
  });

  it("advances when a linked pending approval is deleted", async () => {
    const { companyId, issueId } = await seedIssue();
    const approvalId = randomUUID();
    await db.insert(approvals).values({
      id: approvalId,
      companyId,
      type: "plan",
      status: "pending",
      payload: {},
    });
    await db.insert(issueApprovals).values({ companyId, issueId, approvalId });
    expect(await epoch(issueId)).toBe(1);

    await db.delete(approvals).where(eq(approvals.id, approvalId));
    expect(await epoch(issueId)).toBe(2);
  });

  it("advances when a pause hold starts and ends", async () => {
    const { companyId, issueId } = await seedIssue();
    const holdId = randomUUID();
    await db.insert(issueTreeHolds).values({
      id: holdId,
      companyId,
      rootIssueId: issueId,
      mode: "pause",
      status: "active",
    });
    await db.insert(issueTreeHoldMembers).values({
      companyId,
      holdId,
      issueId,
      issueTitle: "Epoch boundary target",
      issueStatus: "in_progress",
    });
    expect(await epoch(issueId)).toBe(1);

    await db
      .update(issueTreeHolds)
      .set({ status: "released", releasedAt: new Date() })
      .where(eq(issueTreeHolds.id, holdId));
    expect(await epoch(issueId)).toBe(2);

    const resumeHoldId = randomUUID();
    await db.insert(issueTreeHolds).values({
      id: resumeHoldId,
      companyId,
      rootIssueId: issueId,
      mode: "resume",
      status: "active",
    });
    await db.insert(issueTreeHoldMembers).values({
      companyId,
      holdId: resumeHoldId,
      issueId,
      issueTitle: "Epoch boundary target",
      issueStatus: "in_progress",
    });
    await db
      .update(issueTreeHolds)
      .set({ status: "released", releasedAt: new Date() })
      .where(eq(issueTreeHolds.id, resumeHoldId));
    expect(await epoch(issueId)).toBe(2);
  });

  it("advances when a single issue is un-paused out of a still-active hold", async () => {
    const held = await seedIssue();
    const untouched = await seedIssue();
    const holdId = randomUUID();
    await db.insert(issueTreeHolds).values({
      id: holdId,
      companyId: held.companyId,
      rootIssueId: held.issueId,
      mode: "pause",
      status: "active",
    });
    await db.insert(issueTreeHoldMembers).values({
      companyId: held.companyId,
      holdId,
      issueId: held.issueId,
      issueTitle: "Epoch boundary target",
      issueStatus: "in_progress",
    });
    expect(await epoch(held.issueId)).toBe(1);
    const untouchedBefore = await epoch(untouched.issueId);

    // Removing this issue's membership from an active pause hold (without
    // releasing the whole hold) is itself an un-pause for this issue, and
    // must advance its epoch — previously this was a dead DELETE arm because
    // the trigger only fired AFTER INSERT.
    await db
      .delete(issueTreeHoldMembers)
      .where(eq(issueTreeHoldMembers.holdId, holdId));
    expect(await epoch(held.issueId)).toBe(2);
    expect(await epoch(untouched.issueId)).toBe(untouchedBefore);
  });

  it("advances for active routine bindings and status changes, but not a plain re-parent", async () => {
    const bound = await seedIssue();
    const otherParent = await seedIssueInCompany(bound.companyId);
    const routineId = randomUUID();
    await db.insert(routines).values({
      id: routineId,
      companyId: bound.companyId,
      parentIssueId: bound.issueId,
      title: "Bound routine",
      status: "active",
    });
    expect(await epoch(bound.issueId)).toBe(1);

    await db
      .update(routines)
      .set({ lastTriggeredAt: new Date(), updatedAt: new Date() })
      .where(eq(routines.id, routineId));
    expect(await epoch(bound.issueId)).toBe(1);

    // A user-patchable re-parent that leaves the routine's own status
    // unchanged must not reset the retry bound on every open execution issue
    // bound to the routine (TWB-4985 M2). Both the old and new parent still
    // get their own liveness bump (an execution-path change for them), but
    // the routine's bound execution issues are untouched.
    await db
      .update(routines)
      .set({ parentIssueId: otherParent.issueId, updatedAt: new Date() })
      .where(eq(routines.id, routineId));
    expect(await epoch(bound.issueId)).toBe(2);
    expect(await epoch(otherParent.issueId)).toBe(1);

    await db
      .update(routines)
      .set({ status: "paused", updatedAt: new Date() })
      .where(eq(routines.id, routineId));
    expect(await epoch(otherParent.issueId)).toBe(2);
  });

  it("does not reset the retry bound on a routine's open execution issues for a plain re-parent", async () => {
    const parentA = await seedIssue();
    const parentB = await seedIssueInCompany(parentA.companyId);
    const routineId = randomUUID();
    await db.insert(routines).values({
      id: routineId,
      companyId: parentA.companyId,
      parentIssueId: parentA.issueId,
      title: "Bound routine",
      status: "active",
    });
    const execution = await seedIssueInCompany(parentA.companyId, {
      originKind: "routine_execution",
      originId: routineId,
    });
    const executionEpochBefore = await epoch(execution.issueId);

    await db
      .update(routines)
      .set({ parentIssueId: parentB.issueId, updatedAt: new Date() })
      .where(eq(routines.id, routineId));

    expect(await epoch(execution.issueId)).toBe(executionEpochBefore);

    // An actual status transition on the routine still resets the bound
    // execution issues' retry bound.
    await db
      .update(routines)
      .set({ status: "paused", updatedAt: new Date() })
      .where(eq(routines.id, routineId));
    expect(await epoch(execution.issueId)).toBe(executionEpochBefore + 1);
  });

  it("does not reset the retry bound on a routine's open execution issues for an inert-to-inert status change (TWB-5000 R4)", async () => {
    const parent = await seedIssue();
    const routineId = randomUUID();
    await db.insert(routines).values({
      id: routineId,
      companyId: parent.companyId,
      parentIssueId: parent.issueId,
      title: "Bound routine",
      status: "paused",
    });
    const execution = await seedIssueInCompany(parent.companyId, {
      originKind: "routine_execution",
      originId: routineId,
    });
    const executionEpochBefore = await epoch(execution.issueId);

    // Neither side of a paused -> archived transition is 'active', so the
    // bound execution issues' retry bound must be left untouched — a bare
    // OLD.status IS DISTINCT FROM NEW.status check regressed this by bumping
    // on every inert status transition, not just ones touching 'active'.
    await db
      .update(routines)
      .set({ status: "archived", updatedAt: new Date() })
      .where(eq(routines.id, routineId));
    expect(await epoch(execution.issueId)).toBe(executionEpochBefore);
  });

  it("advances for app-layer issue status and assignee mutations", async () => {
    const { companyId, issueId } = await seedIssue({ status: "todo", assigneeUserId: null } as never);
    const agentA = randomUUID();
    const agentB = randomUUID();
    await db.insert(agents).values([
      { id: agentA, companyId, name: "Agent A", status: "idle" },
      { id: agentB, companyId, name: "Agent B", status: "idle" },
    ]);
    const svc = issueService(db);
    const before = await epoch(issueId);

    const started = await svc.update(issueId, {
      status: "in_progress",
      assigneeAgentId: agentA,
    });
    expect(started).not.toBeNull();
    expect(await epoch(issueId)).toBe(before + 1);

    const reassigned = await svc.update(issueId, { assigneeAgentId: agentB });
    expect(reassigned).not.toBeNull();
    expect(await epoch(issueId)).toBe(before + 2);

    // A no-op patch (same status, no fields actually changing) must not bump.
    const noop = await svc.update(issueId, { assigneeAgentId: agentB });
    expect(noop).not.toBeNull();
    expect(await epoch(issueId)).toBe(before + 2);
  });
});
