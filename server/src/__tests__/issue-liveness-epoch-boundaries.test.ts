import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  approvals,
  companies,
  createDb,
  issueApprovals,
  issues,
  issueThreadInteractions,
  issueTreeHoldMembers,
  issueTreeHolds,
  routines,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("durable issue liveness epoch boundaries", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const issueId = randomUUID();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-liveness-epoch-boundaries-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "LE",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Epoch boundary target",
      status: "in_progress",
      priority: "medium",
      assigneeUserId: "board-user",
    });
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function epoch() {
    return db
      .select({ value: issues.livenessEpoch })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]?.value);
  }

  it("advances for interactions but not observation-only timestamps", async () => {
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
    expect(await epoch()).toBe(1);

    await db
      .update(issueThreadInteractions)
      .set({ updatedAt: new Date() })
      .where(eq(issueThreadInteractions.id, interactionId));
    expect(await epoch()).toBe(1);

    await db
      .update(issueThreadInteractions)
      .set({ status: "accepted", resolvedAt: new Date() })
      .where(eq(issueThreadInteractions.id, interactionId));
    expect(await epoch()).toBe(2);

    await db
      .update(issueThreadInteractions)
      .set({ targetUserId: "another-user", updatedAt: new Date() })
      .where(eq(issueThreadInteractions.id, interactionId));
    expect(await epoch()).toBe(2);
  });

  it("advances when approvals are linked, decided, and unlinked", async () => {
    const approvalId = randomUUID();
    await db.insert(approvals).values({
      id: approvalId,
      companyId,
      type: "plan",
      status: "pending",
      payload: {},
    });
    await db.insert(issueApprovals).values({ companyId, issueId, approvalId });
    expect(await epoch()).toBe(3);

    await db
      .update(approvals)
      .set({ status: "approved", decidedAt: new Date() })
      .where(eq(approvals.id, approvalId));
    expect(await epoch()).toBe(4);

    await db.delete(issueApprovals).where(eq(issueApprovals.approvalId, approvalId));
    expect(await epoch()).toBe(4);
    await db.insert(issueApprovals).values({ companyId, issueId, approvalId });
    expect(await epoch()).toBe(4);
  });

  it("advances when a pause hold starts and ends", async () => {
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
    expect(await epoch()).toBe(5);

    await db
      .update(issueTreeHolds)
      .set({ status: "released", releasedAt: new Date() })
      .where(eq(issueTreeHolds.id, holdId));
    expect(await epoch()).toBe(6);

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
    expect(await epoch()).toBe(6);
  });

  it("advances for active routine bindings and status changes", async () => {
    const routineId = randomUUID();
    await db.insert(routines).values({
      id: routineId,
      companyId,
      parentIssueId: issueId,
      title: "Bound routine",
      status: "active",
    });
    expect(await epoch()).toBe(7);

    await db
      .update(routines)
      .set({ lastTriggeredAt: new Date(), updatedAt: new Date() })
      .where(eq(routines.id, routineId));
    expect(await epoch()).toBe(7);

    await db
      .update(routines)
      .set({ status: "paused", updatedAt: new Date() })
      .where(eq(routines.id, routineId));
    expect(await epoch()).toBe(8);
  });

  it("advances when a linked pending approval is deleted", async () => {
    const approvalId = randomUUID();
    await db.insert(approvals).values({
      id: approvalId,
      companyId,
      type: "plan",
      status: "pending",
      payload: {},
    });
    await db.insert(issueApprovals).values({ companyId, issueId, approvalId });
    expect(await epoch()).toBe(9);

    await db.delete(approvals).where(eq(approvals.id, approvalId));
    expect(await epoch()).toBe(10);
  });
});
