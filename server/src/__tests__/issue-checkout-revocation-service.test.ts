import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  instanceSettings,
  issueCheckoutRevocations,
  issueComments,
  issueRelations,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

// TWX-1313: reassigning an issue mid-run revokes the running agent's checkout.
// The revocation must be recorded so the originating run keeps a narrow write
// grace (comment + captured-update trace) instead of silently losing its work.
describeEmbeddedPostgres("issueService checkout revocation grace (TWX-1313)", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-checkout-revocation-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueCheckoutRevocations);
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function agentRow(companyId: string, id: string, name: string) {
    return {
      id,
      companyId,
      name,
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    };
  }

  async function seedCheckedOutIssue() {
    const companyId = randomUUID();
    const ownerAgentId = randomUUID();
    const peerAgentId = randomUUID();
    const checkoutRunId = randomUUID();
    const executionRunId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      agentRow(companyId, ownerAgentId, "Owner"),
      agentRow(companyId, peerAgentId, "Peer"),
    ]);
    await db.insert(heartbeatRuns).values([
      { id: checkoutRunId, companyId, agentId: ownerAgentId, status: "running", startedAt: new Date() },
      { id: executionRunId, companyId, agentId: ownerAgentId, status: "running", startedAt: new Date() },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Mid-run reassignment target",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: ownerAgentId,
      checkoutRunId,
      executionRunId,
    });

    return { companyId, ownerAgentId, peerAgentId, checkoutRunId, executionRunId, issueId };
  }

  it("records revocations for the checkout and execution runs when the assignee changes", async () => {
    const seed = await seedCheckedOutIssue();

    const updated = await svc.update(seed.issueId, {
      assigneeAgentId: seed.peerAgentId,
      actorUserId: "board-user",
    });

    expect(updated?.assigneeAgentId).toBe(seed.peerAgentId);
    expect(updated?.checkoutRunId).toBeNull();
    expect(updated?.executionRunId).toBeNull();

    const revocations = await db
      .select()
      .from(issueCheckoutRevocations)
      .where(eq(issueCheckoutRevocations.issueId, seed.issueId));
    expect(revocations).toHaveLength(2);
    expect(new Set(revocations.map((row) => row.runId))).toEqual(
      new Set([seed.checkoutRunId, seed.executionRunId]),
    );
    for (const row of revocations) {
      expect(row.agentId).toBe(seed.ownerAgentId);
      expect(row.companyId).toBe(seed.companyId);
      expect(row.revokedByUserId).toBe("board-user");
    }

    // The grace is scoped to the revoked agent+run pair.
    await expect(
      svc.consumeCheckoutRevocationGrace(seed.issueId, seed.peerAgentId, seed.checkoutRunId),
    ).resolves.toBe(false);
    await expect(
      svc.consumeCheckoutRevocationGrace(seed.issueId, seed.ownerAgentId, randomUUID()),
    ).resolves.toBe(false);
    await expect(
      svc.consumeCheckoutRevocationGrace(seed.issueId, seed.ownerAgentId, seed.checkoutRunId),
    ).resolves.toBe(true);
    await expect(
      svc.consumeCheckoutRevocationGrace(seed.issueId, seed.ownerAgentId, seed.executionRunId),
    ).resolves.toBe(true);
    // Each revoked run gets exactly one preserved final-write attempt.
    await expect(
      svc.consumeCheckoutRevocationGrace(seed.issueId, seed.ownerAgentId, seed.checkoutRunId),
    ).resolves.toBe(false);
  });

  it("does not record a revocation when the update keeps the assignee", async () => {
    const seed = await seedCheckedOutIssue();

    await svc.update(seed.issueId, { priority: "low", actorUserId: "board-user" });

    const revocations = await db
      .select()
      .from(issueCheckoutRevocations)
      .where(eq(issueCheckoutRevocations.issueId, seed.issueId));
    expect(revocations).toHaveLength(0);
    await expect(
      svc.consumeCheckoutRevocationGrace(seed.issueId, seed.ownerAgentId, seed.checkoutRunId),
    ).resolves.toBe(false);
  });

  it("tolerates repeated reassignment cycles without duplicate revocation rows", async () => {
    const seed = await seedCheckedOutIssue();

    await svc.update(seed.issueId, { assigneeAgentId: seed.peerAgentId, actorUserId: "board-user" });
    // Restore the original checkout state and reassign again — the unique
    // (issueId, runId) pair must be conflict-free.
    await db
      .update(issues)
      .set({ assigneeAgentId: seed.ownerAgentId, checkoutRunId: seed.checkoutRunId })
      .where(eq(issues.id, seed.issueId));
    await svc.update(seed.issueId, { assigneeAgentId: seed.peerAgentId, actorUserId: "board-user" });

    const revocations = await db
      .select()
      .from(issueCheckoutRevocations)
      .where(eq(issueCheckoutRevocations.issueId, seed.issueId));
    expect(revocations).toHaveLength(2);
  });

  it("rejects non-uuid grace lookups without touching the database", async () => {
    const seed = await seedCheckedOutIssue();
    await expect(
      svc.consumeCheckoutRevocationGrace(seed.issueId, seed.ownerAgentId, "not-a-run-id"),
    ).resolves.toBe(false);
  });
});
