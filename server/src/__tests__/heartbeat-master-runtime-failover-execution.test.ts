import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  companySkills,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  instanceSettings,
  issueComments,
  issues,
} from "@paperclipai/db";
import { DEFAULT_MASTER_RUNTIME_FAILOVER } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { instanceSettingsService } from "../services/instance-settings.ts";

const adapterExecute = vi.hoisted(() => vi.fn(async (input: {
  agent: { adapterType: string; adapterConfig: Record<string, unknown> | null };
  config: Record<string, unknown>;
  context: Record<string, unknown>;
}) => ({
  exitCode: 0,
  signal: null,
  timedOut: false,
  sessionParams: { sessionId: `${input.agent.adapterType}-session` },
  sessionDisplayId: `${input.agent.adapterType}-session`,
  provider: input.agent.adapterType,
  model: "test-model",
  resultJson: {
    adapterType: input.agent.adapterType,
    promptTemplate: input.config.promptTemplate,
    masterRuntime: input.context.paperclipMasterRuntime,
  },
})));

const requestedAdapterTypes = vi.hoisted(() => [] as string[]);

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: (adapterType: string) => {
    requestedAdapterTypes.push(adapterType);
    return {
      type: adapterType,
      execute: adapterExecute,
      supportsLocalAgentJwt: false,
    };
  },
  listAdapterModelProfiles: async () => [],
  // No registered "active" server adapter in this mock: secret-field normalization
  // (secrets.listAdapterSchemaSecretFieldKeys) optional-chains getConfigSchema and
  // falls back, matching how an unregistered adapter type behaves at runtime.
  findActiveServerAdapter: () => null,
  runningProcesses: new Map(),
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat master-runtime execution tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("heartbeat master runtime failover execution", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("heartbeat-master-runtime-failover-execution");
    stopDb = started.stop;
    db = createDb(started.connectionString);
  }, 20_000);

  afterEach(async () => {
    adapterExecute.mockClear();
    requestedAdapterTypes.length = 0;
    await db.delete(activityLog);
    await vi.waitFor(async () => {
      await db.delete(heartbeatRunEvents);
      await db.update(activityLog).set({ runId: null });
      await db.delete(issueComments);
      await db.delete(heartbeatRuns);
    }, { timeout: 2_000, interval: 50 });
    await db.delete(activityLog);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(companies);
    await db.delete(instanceSettings);
  });

  afterAll(async () => {
    await db.$client.end();
    await stopDb?.();
  });

  it("executes a limited Claude agent through Codex while preserving source ownership", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      // Satisfy the run-dispatch responsible-user invariant (heartbeat.ts
      // resolveResponsibleUserIdForRun → 422 responsible_user_unresolved) via
      // the company default, since these runs seed no per-run/issue responsible user.
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "ClaudeCoder",
      role: "engineer",
      status: "idle",
      adapterType: "claude_local",
      adapterConfig: {
        promptTemplate: "Follow the heartbeat.",
        timeoutSec: 90,
        model: "claude-should-not-leak",
      },
      runtimeConfig: {},
      permissions: {},
    });
    await instanceSettingsService(db).updateExperimental({
      masterRuntimeFailover: {
        ...DEFAULT_MASTER_RUNTIME_FAILOVER,
        claudeLimitedUntil: "2099-01-01T00:00:00.000Z",
      },
    });

    const heartbeat = heartbeatService(db);
    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      contextSnapshot: {},
    });

    expect(run).not.toBeNull();
    await vi.waitFor(async () => {
      const latest = await heartbeat.getRun(run!.id);
      expect(latest?.status).toBe("succeeded");
    }, { timeout: 5_000 });
    await vi.waitFor(async () => {
      const terminalEvents = await db
        .select({ message: heartbeatRunEvents.message })
        .from(heartbeatRunEvents)
        .where(eq(heartbeatRunEvents.runId, run!.id));
      expect(terminalEvents).toContainEqual({ message: "run succeeded" });
      expect(terminalEvents).toContainEqual({ message: "run scratch cleaned" });
    }, { timeout: 5_000 });

    expect(requestedAdapterTypes).toContain("codex_local");
    expect(adapterExecute).toHaveBeenCalledTimes(1);
    expect(adapterExecute.mock.calls[0]?.[0]).toMatchObject({
      agent: {
        id: agentId,
        adapterType: "codex_local",
        adapterConfig: {
          promptTemplate: "Follow the heartbeat.",
          timeoutSec: 90,
          model: "gpt-5.6-terra",
          modelReasoningEffort: "medium",
        },
      },
      config: {
        promptTemplate: "Follow the heartbeat.",
        timeoutSec: 90,
        model: "gpt-5.6-terra",
        modelReasoningEffort: "medium",
      },
      context: {
        paperclipMasterRuntime: {
          sourceAdapterType: "claude_local",
          executionAdapterType: "codex_local",
          sourceRuntime: "claude",
          targetRuntime: "codex",
          reason: "claude_limited_failover_to_codex",
        },
      },
    });

    const sourceAgent = await db
      .select({ adapterType: agents.adapterType })
      .from(agents)
      .where(eq(agents.id, agentId))
      .then((rows) => rows[0] ?? null);
    expect(sourceAgent?.adapterType).toBe("claude_local");

    await vi.waitFor(async () => {
      const runtimeState = await db
        .select({ adapterType: agentRuntimeState.adapterType, sessionId: agentRuntimeState.sessionId })
        .from(agentRuntimeState)
        .where(eq(agentRuntimeState.agentId, agentId))
        .then((rows) => rows[0] ?? null);
      expect(runtimeState).toMatchObject({
        adapterType: "codex_local",
        sessionId: "codex_local-session",
      });
    }, { timeout: 5_000 });

    const persistedRun = await heartbeat.getRun(run!.id);
    expect(persistedRun?.agentId).toBe(agentId);
    expect(persistedRun?.resultJson).toMatchObject({
      stopReason: "completed",
      adapterType: "codex_local",
      promptTemplate: "Follow the heartbeat.",
      masterRuntime: {
        executionAdapterType: "codex_local",
      },
    });
    expect(persistedRun?.contextSnapshot).toMatchObject({
      paperclipMasterRuntime: {
        executionAdapterType: "codex_local",
      },
    });
  }, 15_000);

  it("posts the all-limited issue notice at most once per cooldown window", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const noticeText =
      "Both master runtimes are currently marked limited. Paperclip will not route this run to non-master adapters.";

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "ClaudeCoder",
      role: "engineer",
      status: "idle",
      adapterType: "claude_local",
      adapterConfig: {
        promptTemplate: "Follow the heartbeat.",
        timeoutSec: 90,
      },
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Repeated limited wakes should not spam the thread",
      status: "todo",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
    });
    await instanceSettingsService(db).updateExperimental({
      masterRuntimeFailover: {
        ...DEFAULT_MASTER_RUNTIME_FAILOVER,
        claudeLimitedUntil: "2099-01-01T00:00:00.000Z",
        codexLimitedUntil: "2099-01-01T00:00:00.000Z",
      },
    });

    const heartbeat = heartbeatService(db);
    const wake = () =>
      heartbeat.wakeup(agentId, {
        source: "on_demand",
        triggerDetail: "manual",
        contextSnapshot: { issueId },
      });
    const readLastHeartbeatAt = () =>
      db
        .select({ lastHeartbeatAt: agents.lastHeartbeatAt })
        .from(agents)
        .where(eq(agents.id, agentId))
        .then((rows) => rows[0]?.lastHeartbeatAt?.getTime() ?? null);
    // The run flips to failed before the issue comment is posted, so also wait
    // for finalizeAgentStatus (which runs after the comment phase) to bump
    // lastHeartbeatAt before inspecting the thread.
    const waitForAllLimitedFailure = async (runId: string, heartbeatAtBefore: number | null) => {
      await vi.waitFor(async () => {
        const latest = await heartbeat.getRun(runId);
        expect(latest?.status).toBe("failed");
        expect(latest?.errorCode).toBe("master_runtime_all_limited");
        expect(await readLastHeartbeatAt()).not.toBe(heartbeatAtBefore);
      }, { timeout: 5_000 });
    };
    const listNotices = () =>
      db
        .select({ id: issueComments.id, body: issueComments.body })
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId))
        .then((rows) => rows.filter((row) => row.body === noticeText));

    let heartbeatAtBefore = await readLastHeartbeatAt();
    const first = await wake();
    expect(first).not.toBeNull();
    await waitForAllLimitedFailure(first!.id, heartbeatAtBefore);
    expect(await listNotices()).toHaveLength(1);

    heartbeatAtBefore = await readLastHeartbeatAt();
    const second = await wake();
    expect(second).not.toBeNull();
    await waitForAllLimitedFailure(second!.id, heartbeatAtBefore);

    const noticesAfterRepeat = await listNotices();
    expect(noticesAfterRepeat).toHaveLength(1);

    // Terminal-run recovery can briefly re-checkout the issue before parking
    // it, so wait for the blocked state instead of asserting it point-in-time.
    await vi.waitFor(async () => {
      const blockedIssue = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      expect(blockedIssue?.status).toBe("blocked");
    }, { timeout: 5_000 });

    // Age the notice past the 6h cooldown window: the next limited wake may
    // post a fresh copy so long-running exhaustion stays visible.
    await db
      .update(issueComments)
      .set({ createdAt: new Date(Date.now() - 7 * 60 * 60 * 1000) })
      .where(eq(issueComments.id, noticesAfterRepeat[0]!.id));

    heartbeatAtBefore = await readLastHeartbeatAt();
    const third = await wake();
    expect(third).not.toBeNull();
    await waitForAllLimitedFailure(third!.id, heartbeatAtBefore);

    expect(await listNotices()).toHaveLength(2);
    expect(adapterExecute).not.toHaveBeenCalled();
  }, 20_000);
});
