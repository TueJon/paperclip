import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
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
} from "./helpers/embedded-postgres.js";
import { activeRoutineContinuationWhere } from "../services/recovery/successful-run-handoff.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres routine-continuation guard tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describe("routine continuation wiring regression guard", () => {
  it.each([
    "../services/heartbeat.ts",
    "../services/recovery/service.ts",
  ])("keeps the shared predicate wired into %s", async (relativePath) => {
    const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
    expect(source).toContain("activeRoutineContinuationWhere({");
  });
});

// TWB-4753: successful-run handoff and stranded reconciliation share this
// fail-closed predicate. Execution provenance alone is not enough: the latest
// reusable dispatch must point at the issue.
describeEmbeddedPostgres("activeRoutineContinuationWhere", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-routine-continuation-guard-");
    db = createDb(tempDb.connectionString);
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

  async function matches(issue: {
    companyId: string;
    id: string;
    originKind: string | null;
    originId: string | null;
  }) {
    const rows = await db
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
      .limit(1);
    return rows.length > 0;
  }

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const trackerId = randomUUID();
    const routineId = randomUUID();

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
    await db.insert(projects).values({ id: projectId, companyId, name: "Ops", status: "in_progress" });
    await db.insert(issues).values({
      id: trackerId,
      companyId,
      projectId,
      title: "Routine tracker",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    await db.insert(routines).values({
      id: routineId,
      companyId,
      projectId,
      parentIssueId: trackerId,
      title: "Daily ops routine",
      assigneeAgentId: agentId,
      status: "active",
    });

    async function makeIssue(input: { originKind?: string; originId?: string | null }) {
      const id = randomUUID();
      await db.insert(issues).values({
        id,
        companyId,
        projectId,
        title: "Issue",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        originKind: input.originKind ?? "manual",
        originId: input.originId ?? null,
      });
      return id;
    }

    async function linkLatestRun(issueId: string, status = "issue_created") {
      await db.insert(routineRuns).values({
        companyId,
        routineId,
        source: "schedule",
        status,
        linkedIssueId: issueId,
      });
    }

    async function recordSuppressedRun(status = "skipped") {
      await db.insert(routineRuns).values({
        companyId,
        routineId,
        source: "schedule",
        status,
        linkedIssueId: null,
      });
    }

    return { companyId, routineId, trackerId, makeIssue, linkLatestRun, recordSuppressedRun };
  }

  it("matches the routine's parent tracker issue", async () => {
    const { companyId, trackerId } = await seed();
    expect(await matches({ companyId, id: trackerId, originKind: "manual", originId: null })).toBe(true);
  });

  it.each(["coalesce_if_active", "skip_if_active"])(
    "matches the current routine-execution target for %s",
    async (concurrencyPolicy) => {
      const { companyId, routineId, makeIssue, linkLatestRun } = await seed();
      await db.update(routines).set({ concurrencyPolicy }).where(eq(routines.id, routineId));
      const execIssueId = await makeIssue({ originKind: "routine_execution", originId: routineId });
      await linkLatestRun(execIssueId);
      expect(
        await matches({ companyId, id: execIssueId, originKind: "routine_execution", originId: routineId }),
      ).toBe(true);
    },
  );

  it("does not match a manual issue unrelated to any routine", async () => {
    const { companyId, makeIssue } = await seed();
    const manualId = await makeIssue({});
    expect(await matches({ companyId, id: manualId, originKind: "manual", originId: null })).toBe(false);
  });

  it("does not match a routine-execution issue whose routine is not active", async () => {
    const { companyId, routineId, makeIssue, linkLatestRun } = await seed();
    await db.update(routines).set({ status: "paused" }).where(eq(routines.id, routineId));
    const execIssueId = await makeIssue({ originKind: "routine_execution", originId: routineId });
    await linkLatestRun(execIssueId);
    expect(
      await matches({ companyId, id: execIssueId, originKind: "routine_execution", originId: routineId }),
    ).toBe(false);
  });

  it.each(["archived", "draft"])("does not match a %s routine", async (status) => {
    const { companyId, routineId, makeIssue, linkLatestRun } = await seed();
    await db.update(routines).set({ status }).where(eq(routines.id, routineId));
    const execIssueId = await makeIssue({ originKind: "routine_execution", originId: routineId });
    await linkLatestRun(execIssueId);
    expect(
      await matches({ companyId, id: execIssueId, originKind: "routine_execution", originId: routineId }),
    ).toBe(false);
  });

  it("does not match always_enqueue execution provenance", async () => {
    const { companyId, routineId, makeIssue, linkLatestRun } = await seed();
    await db.update(routines).set({ concurrencyPolicy: "always_enqueue" }).where(eq(routines.id, routineId));
    const execIssueId = await makeIssue({ originKind: "routine_execution", originId: routineId });
    await linkLatestRun(execIssueId);
    expect(
      await matches({ companyId, id: execIssueId, originKind: "routine_execution", originId: routineId }),
    ).toBe(false);
  });

  it("does not match a historical target superseded by a newer linked issue", async () => {
    const { companyId, routineId, makeIssue, linkLatestRun } = await seed();
    const historicalIssueId = await makeIssue({ originKind: "routine_execution", originId: routineId });
    await linkLatestRun(historicalIssueId);
    const currentIssueId = await makeIssue({ originKind: "routine_execution", originId: routineId });
    await linkLatestRun(currentIssueId);

    expect(
      await matches({ companyId, id: historicalIssueId, originKind: "routine_execution", originId: routineId }),
    ).toBe(false);
    expect(
      await matches({ companyId, id: currentIssueId, originKind: "routine_execution", originId: routineId }),
    ).toBe(true);
  });

  it.each(["failed", "received"])("does not match when the latest dispatch is %s", async (status) => {
    const { companyId, routineId, makeIssue, linkLatestRun } = await seed();
    const execIssueId = await makeIssue({ originKind: "routine_execution", originId: routineId });
    await linkLatestRun(execIssueId, status);
    expect(
      await matches({ companyId, id: execIssueId, originKind: "routine_execution", originId: routineId }),
    ).toBe(false);
  });

  // TWB-4983 (TWB-4753 fix B2): a null-linked suppressed run (paused project,
  // worktree cutoff, quiet activity gate) must never supersede the real latest
  // linked dispatch when picking the current target.
  it("still matches through a later null-linked suppressed run", async () => {
    const { companyId, routineId, makeIssue, linkLatestRun, recordSuppressedRun } = await seed();
    const execIssueId = await makeIssue({ originKind: "routine_execution", originId: routineId });
    await linkLatestRun(execIssueId);
    await recordSuppressedRun("skipped");
    expect(
      await matches({ companyId, id: execIssueId, originKind: "routine_execution", originId: routineId }),
    ).toBe(true);
  });

  it("does not resurrect a failed target via a later null-linked suppressed run", async () => {
    const { companyId, routineId, makeIssue, linkLatestRun, recordSuppressedRun } = await seed();
    const execIssueId = await makeIssue({ originKind: "routine_execution", originId: routineId });
    await linkLatestRun(execIssueId, "failed");
    await recordSuppressedRun("skipped");
    expect(
      await matches({ companyId, id: execIssueId, originKind: "routine_execution", originId: routineId }),
    ).toBe(false);
  });
});
