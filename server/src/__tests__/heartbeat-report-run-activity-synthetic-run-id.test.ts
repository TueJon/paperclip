import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";

vi.mock("../telemetry.ts", () => ({
  getTelemetryClient: () => ({ track: vi.fn() }),
}));

vi.mock("@paperclipai/shared/telemetry", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/shared/telemetry")>(
    "@paperclipai/shared/telemetry",
  );
  return {
    ...actual,
    trackAgentFirstHeartbeat: vi.fn(),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres reportRunActivity synthetic-run-id tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("reportRunActivity with synthetic run ids", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-report-run-activity-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await db.execute(`TRUNCATE TABLE "companies" CASCADE`);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedDetachedRun() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Synthetic Run Co",
      issuePrefix: "SYN",
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Coder",
      role: "engineer",
      status: "running",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
      triggerDetail: "system",
      startedAt: new Date(),
      error: "Child process detached",
      errorCode: "process_detached",
      logBytes: 0,
    });
    return { runId };
  }

  it("no-ops on non-uuid manual run ids instead of throwing on the uuid PK (TWX-2191)", async () => {
    const { runId } = await seedDetachedRun();
    const heartbeat = heartbeatService(db);

    for (const syntheticRunId of ["manual-jonas-review-static", "manual-jonas-review-1784736169", "heartbeat-20260714T000000Z"]) {
      await expect(heartbeat.reportRunActivity(syntheticRunId)).resolves.toBeNull();
    }

    const untouched = await db
      .select({ error: heartbeatRuns.error, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]);
    expect(untouched).toMatchObject({ error: "Child process detached", errorCode: "process_detached" });
  });

  it("still clears the detached warning for real uuid run ids", async () => {
    const { runId } = await seedDetachedRun();
    const heartbeat = heartbeatService(db);

    const cleared = await heartbeat.reportRunActivity(runId);
    expect(cleared).toMatchObject({ id: runId, error: null, errorCode: null });
  });
});
