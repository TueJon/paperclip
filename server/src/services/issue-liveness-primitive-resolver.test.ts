import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  issues,
  projects,
  routineRuns,
  routines,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { resolveIssueLivenessPrimitive } from "./issue-liveness-primitive-resolver.js";
import { issueService } from "./issues.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue-liveness-primitive-resolver tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// TWB-4984 (Phase 6A fix): the route-facing resolver must never over-report
// `blocker` or `participant`. Prior behavior derived `hasLiveBlocker` from a
// raw relation-count that included done/cancelled/hidden blockers, and read
// `currentParticipant` without the `status === "pending"` guard used
// elsewhere (attention.ts, heartbeat.ts) -- so a `changes_requested` state
// wrongly reported "Live -- review participant".
describeEmbeddedPostgres("resolveIssueLivenessPrimitive", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let svc!: ReturnType<typeof issueService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-liveness-primitive-resolver-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(routineRuns);
    await db.delete(routines);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompanyAndAgent() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Engineer",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return { companyId, agentId };
  }

  async function makeIssue(companyId: string, agentId: string, overrides: Record<string, unknown> = {}) {
    const id = randomUUID();
    await db.insert(issues).values({
      id,
      companyId,
      title: "Issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      originKind: "manual",
      originId: null,
      ...overrides,
    });
    return id;
  }

  function resolverRow(issue: {
    id: string;
    companyId: string;
    originKind: string | null;
    originId: string | null;
    monitorNextCheckAt?: Date | null;
    executionState?: unknown;
  }) {
    return {
      id: issue.id,
      companyId: issue.companyId,
      originKind: issue.originKind,
      originId: issue.originId,
      monitorNextCheckAt: issue.monitorNextCheckAt ?? null,
      executionState: issue.executionState ?? null,
    };
  }

  it("does not report a blocker whose blocking issue is done, cancelled, or hidden", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const blockedId = await makeIssue(companyId, agentId, { status: "blocked" });
    const doneBlockerId = await makeIssue(companyId, agentId, { status: "done" });
    const cancelledBlockerId = await makeIssue(companyId, agentId, { status: "cancelled" });
    const hiddenBlockerId = await makeIssue(companyId, agentId, { status: "todo", hiddenAt: new Date() });

    await svc.update(blockedId, {
      blockedByIssueIds: [doneBlockerId, cancelledBlockerId, hiddenBlockerId],
    });

    expect(await svc.hasLiveBlocker(companyId, blockedId, db)).toBe(false);

    const result = await resolveIssueLivenessPrimitive(
      db,
      resolverRow({ id: blockedId, companyId, originKind: "manual", originId: null }),
      {
        hasLiveBlocker: await svc.hasLiveBlocker(companyId, blockedId, db),
        activeRecoveryAction: null,
      },
    );
    expect(result.type).toBe("none");
  });

  it("reports a blocker while at least one blocking issue is live", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const blockedId = await makeIssue(companyId, agentId, { status: "blocked" });
    const doneBlockerId = await makeIssue(companyId, agentId, { status: "done" });
    const liveBlockerId = await makeIssue(companyId, agentId, { status: "todo" });

    await svc.update(blockedId, {
      blockedByIssueIds: [doneBlockerId, liveBlockerId],
    });

    expect(await svc.hasLiveBlocker(companyId, blockedId, db)).toBe(true);

    const result = await resolveIssueLivenessPrimitive(
      db,
      resolverRow({ id: blockedId, companyId, originKind: "manual", originId: null }),
      {
        hasLiveBlocker: await svc.hasLiveBlocker(companyId, blockedId, db),
        activeRecoveryAction: null,
      },
    );
    expect(result.type).toBe("blocker");
  });

  it("does not report a participant when the execution state is changes_requested", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = await makeIssue(companyId, agentId, { status: "in_progress" });

    const result = await resolveIssueLivenessPrimitive(
      db,
      resolverRow({
        id: issueId,
        companyId,
        originKind: "manual",
        originId: null,
        executionState: {
          status: "changes_requested",
          currentStageId: randomUUID(),
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId },
          returnAssignee: { type: "agent", agentId },
          completedStageIds: [],
          lastDecisionId: randomUUID(),
          lastDecisionOutcome: "changes_requested",
        },
      }),
      { hasLiveBlocker: false, activeRecoveryAction: null },
    );
    expect(result.type).toBe("none");
  });

  it("reports a participant when the execution state is pending", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = await makeIssue(companyId, agentId, { status: "in_progress" });

    const result = await resolveIssueLivenessPrimitive(
      db,
      resolverRow({
        id: issueId,
        companyId,
        originKind: "manual",
        originId: null,
        executionState: {
          status: "pending",
          currentStageId: randomUUID(),
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId },
          returnAssignee: { type: "agent", agentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      }),
      { hasLiveBlocker: false, activeRecoveryAction: null },
    );
    expect(result.type).toBe("participant");
  });

  it("does not report a participant from a malformed pending execution state", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = await makeIssue(companyId, agentId, { status: "in_progress" });

    const result = await resolveIssueLivenessPrimitive(
      db,
      resolverRow({
        id: issueId,
        companyId,
        originKind: "manual",
        originId: null,
        executionState: {
          status: "pending",
          currentParticipant: { type: "agent", agentId: "not-a-uuid" },
        },
      }),
      { hasLiveBlocker: false, activeRecoveryAction: null },
    );
    expect(result.type).toBe("none");
  });

  it("does not report a routine bound to a paused or archived tracker routine", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const trackerId = await makeIssue(companyId, agentId, {});
    await db.insert(routines).values({
      companyId,
      parentIssueId: trackerId,
      title: "Routine",
      assigneeAgentId: agentId,
      status: "paused",
    });

    const result = await resolveIssueLivenessPrimitive(
      db,
      resolverRow({ id: trackerId, companyId, originKind: "manual", originId: null }),
      { hasLiveBlocker: false, activeRecoveryAction: null },
    );
    expect(result.type).toBe("none");
  });

  it("reports a routine bound to the active tracker routine", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const trackerId = await makeIssue(companyId, agentId, {});
    const routineId = randomUUID();
    await db.insert(routines).values({
      id: routineId,
      companyId,
      parentIssueId: trackerId,
      title: "Routine",
      assigneeAgentId: agentId,
      status: "active",
    });

    const result = await resolveIssueLivenessPrimitive(
      db,
      resolverRow({ id: trackerId, companyId, originKind: "manual", originId: null }),
      { hasLiveBlocker: false, activeRecoveryAction: null },
    );
    expect(result).toEqual(
      expect.objectContaining({ type: "routine", routineId }),
    );
  });

  it("reports a routine through the reusable-execution branch", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const routineId = randomUUID();
    await db.insert(routines).values({
      id: routineId,
      companyId,
      title: "Reusable routine",
      assigneeAgentId: agentId,
      status: "active",
      concurrencyPolicy: "coalesce_if_active",
    });
    const execIssueId = await makeIssue(companyId, agentId, {
      originKind: "routine_execution",
      originId: routineId,
    });
    await db.insert(routineRuns).values({
      companyId,
      routineId,
      source: "schedule",
      status: "issue_created",
      linkedIssueId: execIssueId,
    });

    const result = await resolveIssueLivenessPrimitive(
      db,
      resolverRow({ id: execIssueId, companyId, originKind: "routine_execution", originId: routineId }),
      { hasLiveBlocker: false, activeRecoveryAction: null },
    );
    expect(result).toEqual(
      expect.objectContaining({ type: "routine", routineId }),
    );
  });

  it("does not match the reusable-execution branch once the routine is archived", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const routineId = randomUUID();
    await db.insert(routines).values({
      id: routineId,
      companyId,
      title: "Reusable routine",
      assigneeAgentId: agentId,
      status: "archived",
      concurrencyPolicy: "coalesce_if_active",
    });
    const execIssueId = await makeIssue(companyId, agentId, {
      originKind: "routine_execution",
      originId: routineId,
    });
    await db.insert(routineRuns).values({
      companyId,
      routineId,
      source: "schedule",
      status: "issue_created",
      linkedIssueId: execIssueId,
    });

    const result = await resolveIssueLivenessPrimitive(
      db,
      resolverRow({ id: execIssueId, companyId, originKind: "routine_execution", originId: routineId }),
      { hasLiveBlocker: false, activeRecoveryAction: null },
    );
    expect(result.type).toBe("none");
  });
});
