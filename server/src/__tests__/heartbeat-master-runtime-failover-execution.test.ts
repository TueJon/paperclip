import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  agentRuntimeState,
  agents,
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
import {
  MASTER_RUNTIME_ALL_LIMITED_RETRY_REASON,
  MASTER_RUNTIME_FAILOVER_DEFERRED_RETRY_REASON,
  heartbeatService,
} from "../services/heartbeat.ts";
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
  listAdapterModelProfiles: async (adapterType: string) =>
    adapterType === "codex_local"
      ? [
          {
            key: "cheap",
            label: "Cheap",
            adapterConfig: {
              model: "codex-cheap-default",
              modelReasoningEffort: "low",
            },
            source: "adapter_default",
          },
        ]
      : [],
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
    const heartbeat = heartbeatService(db);
    const runIds = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns);
    await Promise.all(
      runIds.map(({ id }) => heartbeat.waitForRunExecutionDrain(id, { timeoutMs: 5_000 })),
    );
    await db.execute(sql.raw(`TRUNCATE TABLE "companies" CASCADE`));
    await db.delete(instanceSettings);
  });

  afterAll(async () => {
    await db.$client.end();
    await stopDb?.();
  });

  it("executes a limited Claude agent through Codex while preserving source ownership", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();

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
    // This is the production regression: a Claude-specific issue override used
    // to be merged after failover had sanitized the agent config, passing the
    // invalid Claude model to Codex.
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Run through the fallback runtime",
      status: "todo",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      assigneeAdapterOverrides: {
        adapterConfig: {
          model: "claude-haiku-4-5-20251001",
          effort: "high",
        },
      },
    });

    const heartbeat = heartbeatService(db);
    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      contextSnapshot: { issueId },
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
    const executeInput = adapterExecute.mock.calls[0]?.[0];
    expect(executeInput?.agent).toMatchObject({
      id: agentId,
      adapterType: "codex_local",
    });
    expect(executeInput?.agent.adapterConfig).toEqual({
      promptTemplate: "Follow the heartbeat.",
      timeoutSec: 90,
      model: "gpt-5.6-terra",
      modelReasoningEffort: "medium",
    });
    const runScratchDir = (
      executeInput?.config.env as Record<string, unknown> | undefined
    )?.PAPERCLIP_RUN_SCRATCH_DIR;
    expect(runScratchDir).toEqual(expect.any(String));
    expect(executeInput?.config).toMatchObject({
      promptTemplate: "Follow the heartbeat.",
      timeoutSec: 90,
      model: "gpt-5.6-terra",
      modelReasoningEffort: "medium",
      env: {
        PAPERCLIP_RUN_SCRATCH_DIR: runScratchDir,
        PAPERCLIP_SCRATCH_DIR: runScratchDir,
        PAPERCLIP_TASK_SCRATCH_DIR: runScratchDir,
        PAPERCLIP_TMPDIR: runScratchDir,
        TEMP: runScratchDir,
        TMP: runScratchDir,
        TMPDIR: runScratchDir,
      },
      paperclipRuntimeSkills: expect.arrayContaining(
        [
          "paperclip",
          "paperclip-board",
          "paperclip-converting-plans-to-tasks",
          "paperclip-create-agent",
          "para-memory-files",
        ].map((runtimeName) =>
          expect.objectContaining({
            key: `paperclipai/paperclip/${runtimeName}`,
            runtimeName,
            source: expect.stringMatching(new RegExp(`/skills/${runtimeName}$`)),
            sourceStatus: "available",
          }),
        ),
      ),
    });
    expect(executeInput?.context.paperclipMasterRuntime).toEqual({
      mode: "auto",
      sourceAdapterType: "claude_local",
      executionAdapterType: "codex_local",
      sourceRuntime: "claude",
      targetRuntime: "codex",
      reason: "claude_limited_failover_to_codex",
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

  it("defers a cross-runtime run when the agent requires its source runtime", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const now = Date.now();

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
      name: "HostOps",
      role: "engineer",
      status: "idle",
      adapterType: "claude_local",
      adapterConfig: {
        promptTemplate: "Inspect host services.",
      },
      runtimeConfig: {
        masterRuntimeFailover: {
          policy: "defer",
        },
      },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Run the host health sweep",
      status: "todo",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
    });
    await instanceSettingsService(db).updateExperimental({
      masterRuntimeFailover: {
        ...DEFAULT_MASTER_RUNTIME_FAILOVER,
        claudeLimitedUntil: new Date(now + 60 * 60 * 1_000).toISOString(),
      },
    });

    const heartbeat = heartbeatService(db);
    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
    });

    expect(run).not.toBeNull();
    await vi.waitFor(async () => {
      expect(await heartbeat.getRun(run!.id)).toMatchObject({
        status: "failed",
        errorCode: "master_runtime_failover_deferred",
        resultJson: {
          stopReason: "master_runtime_failover_deferred",
          sourceAdapterType: "claude_local",
          deferredAdapterType: "codex_local",
          sourceRuntime: "claude",
          policy: "defer",
        },
      });
      const retry = await db
        .select({
          id: heartbeatRuns.id,
          status: heartbeatRuns.status,
          reason: heartbeatRuns.scheduledRetryReason,
          attempt: heartbeatRuns.scheduledRetryAttempt,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.retryOfRunId, run!.id))
        .then((rows) => rows[0] ?? null);
      expect(retry).toMatchObject({
        status: "scheduled_retry",
        reason: MASTER_RUNTIME_FAILOVER_DEFERRED_RETRY_REASON,
        attempt: 1,
      });
    }, { timeout: 5_000 });

    expect(adapterExecute).not.toHaveBeenCalled();
    const issue = await db
      .select({ status: issues.status, executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    const retry = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, run!.id))
      .then((rows) => rows[0] ?? null);
    expect(issue).toEqual({
      status: "in_progress",
      executionRunId: retry?.id,
    });
  }, 15_000);

  it("fails closed on an invalid policy during a forced cross-runtime switch", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();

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
      name: "HostOps",
      role: "engineer",
      status: "idle",
      adapterType: "claude_local",
      adapterConfig: {
        promptTemplate: "Inspect host services.",
      },
      runtimeConfig: {
        masterRuntimeFailover: {
          policy: "Defer",
        },
      },
      permissions: {},
    });
    await instanceSettingsService(db).updateExperimental({
      masterRuntimeFailover: {
        ...DEFAULT_MASTER_RUNTIME_FAILOVER,
        mode: "force_codex",
        activeRuntime: "codex",
      },
    });

    const beforeWake = Date.now();
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      contextSnapshot: {},
    });

    expect(run).not.toBeNull();
    await vi.waitFor(async () => {
      expect(await heartbeat.getRun(run!.id)).toMatchObject({
        status: "failed",
        errorCode: "master_runtime_failover_deferred",
        resultJson: {
          reason: "forced_codex_override",
          policy: "defer",
        },
      });
      const retry = await db
        .select({
          status: heartbeatRuns.status,
          reason: heartbeatRuns.scheduledRetryReason,
          attempt: heartbeatRuns.scheduledRetryAttempt,
          scheduledAt: heartbeatRuns.scheduledRetryAt,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.retryOfRunId, run!.id))
        .then((rows) => rows[0] ?? null);
      expect(retry).toMatchObject({
        status: "scheduled_retry",
        reason: MASTER_RUNTIME_FAILOVER_DEFERRED_RETRY_REASON,
        attempt: 1,
      });
      expect(retry?.scheduledAt?.getTime()).toBeGreaterThan(
        beforeWake + 6 * 60 * 60 * 1_000,
      );
    }, { timeout: 5_000 });

    const events = await db
      .select({ message: heartbeatRunEvents.message })
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, run!.id));
    expect(events).toContainEqual({
      message:
        "Invalid agent master-runtime failover policy was coerced to defer; only allow or defer are accepted",
    });
    expect(adapterExecute).not.toHaveBeenCalled();
  }, 15_000);

  it("parks a forced cross-runtime deferral after bounded policy checks", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const now = new Date();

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
      name: "HostOps",
      role: "engineer",
      status: "idle",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: {
        masterRuntimeFailover: {
          policy: "defer",
        },
      },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      responsibleUserId: "responsible-user",
      scheduledRetryAttempt: 6,
      scheduledRetryReason: MASTER_RUNTIME_FAILOVER_DEFERRED_RETRY_REASON,
      contextSnapshot: {
        issueId,
        wakeReason: MASTER_RUNTIME_FAILOVER_DEFERRED_RETRY_REASON,
      },
      updatedAt: now,
      createdAt: now,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Wait for the host-capable runtime",
      status: "in_progress",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      executionRunId: runId,
      executionAgentNameKey: "hostops",
      executionLockedAt: now,
    });
    await instanceSettingsService(db).updateExperimental({
      masterRuntimeFailover: {
        ...DEFAULT_MASTER_RUNTIME_FAILOVER,
        mode: "force_codex",
        activeRuntime: "codex",
      },
    });

    const heartbeat = heartbeatService(db);
    await heartbeat.resumeQueuedRuns();
    await vi.waitFor(async () => {
      expect(await heartbeat.getRun(runId)).toMatchObject({
        status: "failed",
        errorCode: "master_runtime_failover_deferred",
      });
      const issue = await db
        .select({ status: issues.status, executionRunId: issues.executionRunId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      expect(issue).toEqual({
        status: "blocked",
        executionRunId: null,
      });
    }, { timeout: 5_000 });

    const retries = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(retries).toHaveLength(0);
    const comments = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain(
      "unset force mode or set the agent policy to allow",
    );
    expect(adapterExecute).not.toHaveBeenCalled();
  }, 20_000);

  it("uses target profile defaults while preserving disabled agent profile policy during failover", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();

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
        model: "claude-primary",
      },
      runtimeConfig: {
        modelProfiles: {
          cheap: {
            adapterConfig: {
              model: "claude-haiku-4-5-20251001",
              effort: "low",
            },
          },
        },
      },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Finish the successful-run handoff",
      status: "todo",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      assigneeAdapterOverrides: { modelProfile: "cheap" },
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
      triggerDetail: "finish_successful_run_handoff",
      contextSnapshot: { issueId },
    });

    expect(run).not.toBeNull();
    await vi.waitFor(async () => {
      const latest = await heartbeat.getRun(run!.id);
      expect(latest?.status).toBe("succeeded");
    }, { timeout: 5_000 });

    expect(adapterExecute).toHaveBeenCalledTimes(1);
    const executeInput = adapterExecute.mock.calls[0]?.[0];
    expect(executeInput?.agent).toMatchObject({
      adapterType: "codex_local",
      adapterConfig: {
        model: "gpt-5.6-terra",
        modelReasoningEffort: "medium",
      },
    });
    expect(executeInput?.context.paperclipModelProfile).toMatchObject({
      requested: "cheap",
      applied: "cheap",
      configSource: "adapter_default",
    });
    expect(executeInput?.config).toMatchObject({
      model: "codex-cheap-default",
      modelReasoningEffort: "low",
    });
    expect(executeInput?.config).not.toMatchObject({
      model: "claude-haiku-4-5-20251001",
    });

    await heartbeat.waitForRunExecutionDrain(run!.id, { timeoutMs: 5_000 });
    adapterExecute.mockClear();
    const disabledIssueId = randomUUID();
    await db.update(agents).set({
      runtimeConfig: {
        modelProfiles: {
          cheap: {
            enabled: false,
            adapterConfig: {
              model: "claude-haiku-4-5-20251001",
              effort: "low",
            },
          },
        },
      },
    }).where(eq(agents.id, agentId));
    await db.insert(issues).values({
      id: disabledIssueId,
      companyId,
      title: "Keep the disabled profile policy during failover",
      status: "todo",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      assigneeAdapterOverrides: { modelProfile: "cheap" },
    });

    const disabledRun = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "finish_successful_run_handoff",
      contextSnapshot: { issueId: disabledIssueId },
    });

    expect(disabledRun).not.toBeNull();
    await vi.waitFor(async () => {
      const latest = await heartbeat.getRun(disabledRun!.id);
      expect(latest?.status).toBe("succeeded");
    }, { timeout: 5_000 });

    expect(adapterExecute).toHaveBeenCalledTimes(1);
    const disabledExecuteInput = adapterExecute.mock.calls[0]?.[0];
    expect(disabledExecuteInput?.context.paperclipModelProfile).toMatchObject({
      requested: "cheap",
      applied: null,
      configSource: null,
      fallbackReason: "agent_runtime_profile_disabled",
    });
    expect(disabledExecuteInput?.config).toMatchObject({
      model: "gpt-5.6-terra",
      modelReasoningEffort: "medium",
    });
    expect(disabledExecuteInput?.config).not.toMatchObject({
      model: "claude-haiku-4-5-20251001",
    });
  }, 15_000);

  it("records a forwarded Claude limit against Claude instead of the selected Codex adapter", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();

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
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Attribute the provider limit",
      status: "todo",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
    });
    const retryNotBefore = new Date(Date.now() + 2 * 60 * 60 * 1_000).toISOString();
    adapterExecute.mockResolvedValueOnce({
      exitCode: 1,
      signal: null,
      timedOut: false,
      provider: "openai",
      errorCode: "provider_quota",
      errorFamily: "provider_quota",
      errorMessage:
        "Claude run failed: subtype=success: You've hit your session limit; resets 4:30pm (UTC)",
      retryNotBefore,
      resultJson: { errorFamily: "provider_quota", retryNotBefore },
    });

    const heartbeat = heartbeatService(db);
    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      contextSnapshot: { issueId },
    });
    expect(run).not.toBeNull();
    await vi.waitFor(async () => {
      expect(await heartbeat.getRun(run!.id)).toMatchObject({ status: "failed" });
      expect((await instanceSettingsService(db).getExperimental()).masterRuntimeFailover).toMatchObject({
        claudeLimitedUntil: retryNotBefore,
        codexLimitedUntil: null,
        reason: "claude_hard_limit",
      });
    }, { timeout: 5_000 });
  }, 15_000);

  it("queues a durable retry for an all-limited wake without blocking the issue", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const now = Date.now();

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
      title: "Resume after both master runtimes cool down",
      status: "todo",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
    });
    await instanceSettingsService(db).updateExperimental({
      masterRuntimeFailover: {
        ...DEFAULT_MASTER_RUNTIME_FAILOVER,
        claudeLimitedUntil: new Date(now + 60 * 60 * 1_000).toISOString(),
        codexLimitedUntil: new Date(now + 2 * 60 * 60 * 1_000).toISOString(),
      },
    });

    const heartbeat = heartbeatService(db);
    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      contextSnapshot: { issueId },
    });
    expect(run).not.toBeNull();
    await vi.waitFor(async () => {
      const latest = await heartbeat.getRun(run!.id);
      expect(latest).toMatchObject({
        status: "failed",
        errorCode: "master_runtime_all_limited",
      });
      const retry = await db
        .select({
          id: heartbeatRuns.id,
          status: heartbeatRuns.status,
          attempt: heartbeatRuns.scheduledRetryAttempt,
          reason: heartbeatRuns.scheduledRetryReason,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.retryOfRunId, run!.id))
        .then((rows) => rows[0] ?? null);
      expect(retry).toMatchObject({
        status: "scheduled_retry",
        attempt: 1,
        reason: MASTER_RUNTIME_ALL_LIMITED_RETRY_REASON,
      });
    }, { timeout: 5_000 });

    const retry = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, run!.id))
      .then((rows) => rows[0] ?? null);
    const issue = await db
      .select({ status: issues.status, executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue).toEqual({ status: "todo", executionRunId: retry?.id });
    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
    expect(adapterExecute).not.toHaveBeenCalled();
  }, 15_000);

  it.each([
    {
      name: "preserves the attempt for a capped cooldown segment",
      firstCooldownHours: 7,
      secondCooldownHours: 8,
      expectedStatus: "in_progress" as const,
      expectedRetryAttempt: 6,
    },
    {
      name: "exhausts an uncapped same-reason cooldown recheck",
      firstCooldownHours: 1,
      secondCooldownHours: 2,
      expectedStatus: "blocked" as const,
      expectedRetryAttempt: null,
    },
  ])("$name", async ({
    firstCooldownHours,
    secondCooldownHours,
    expectedStatus,
    expectedRetryAttempt,
  }) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const now = new Date();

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
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      responsibleUserId: "responsible-user",
      scheduledRetryAttempt: 6,
      scheduledRetryReason: MASTER_RUNTIME_ALL_LIMITED_RETRY_REASON,
      contextSnapshot: { issueId, wakeReason: MASTER_RUNTIME_ALL_LIMITED_RETRY_REASON },
      updatedAt: now,
      createdAt: now,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Recheck both master runtimes",
      status: "in_progress",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      executionRunId: runId,
      executionAgentNameKey: "claudecoder",
      executionLockedAt: now,
    });
    await instanceSettingsService(db).updateExperimental({
      masterRuntimeFailover: {
        ...DEFAULT_MASTER_RUNTIME_FAILOVER,
        claudeLimitedUntil: new Date(
          now.getTime() + firstCooldownHours * 60 * 60 * 1_000,
        ).toISOString(),
        codexLimitedUntil: new Date(
          now.getTime() + secondCooldownHours * 60 * 60 * 1_000,
        ).toISOString(),
      },
    });

    const heartbeat = heartbeatService(db);
    await heartbeat.resumeQueuedRuns();
    await vi.waitFor(async () => {
      expect(await heartbeat.getRun(runId)).toMatchObject({
        status: "failed",
        errorCode: "master_runtime_all_limited",
      });
      const issue = await db
        .select({ status: issues.status, executionRunId: issues.executionRunId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      expect(issue?.status).toBe(expectedStatus);
      if (expectedRetryAttempt === null) {
        expect(issue?.executionRunId).toBeNull();
      } else {
        expect(issue?.executionRunId).not.toBe(runId);
      }
    }, { timeout: 5_000 });

    const retry = await db
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
        attempt: heartbeatRuns.scheduledRetryAttempt,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, runId))
      .then((rows) => rows[0] ?? null);
    if (expectedRetryAttempt === null) {
      expect(retry).toBeNull();
    } else {
      expect(retry).toMatchObject({
        status: "scheduled_retry",
        attempt: expectedRetryAttempt,
      });
    }
    const comments = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(expectedStatus === "blocked" ? 1 : 0);
    expect(adapterExecute).not.toHaveBeenCalled();
  }, 20_000);

  it.each([
    { mode: "force_claude" as const, adapterType: "claude_local", runtime: "claude" },
    { mode: "force_codex" as const, adapterType: "codex_local", runtime: "codex" },
  ])("parks a hard-limited $mode run without retrying", async ({ mode, adapterType, runtime }) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const now = new Date();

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
      name: `${runtime}Coder`,
      role: "engineer",
      status: "idle",
      adapterType,
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      responsibleUserId: "responsible-user",
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      updatedAt: now,
      createdAt: now,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: `Stop forced ${runtime} after its hard limit`,
      status: "in_progress",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      executionRunId: runId,
      executionAgentNameKey: `${runtime}coder`,
      executionLockedAt: now,
    });
    await instanceSettingsService(db).updateExperimental({
      masterRuntimeFailover: {
        ...DEFAULT_MASTER_RUNTIME_FAILOVER,
        mode,
      },
    });
    adapterExecute.mockResolvedValueOnce({
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: "You've hit your usage limit; try again later.",
      errorCode: "provider_quota",
      retryNotBefore: new Date(now.getTime() + 2 * 60 * 60 * 1_000).toISOString(),
      resultJson: { stopReason: "provider_quota" },
    });

    const heartbeat = heartbeatService(db);
    await heartbeat.resumeQueuedRuns();
    await vi.waitFor(async () => {
      expect(await heartbeat.getRun(runId)).toMatchObject({ status: "failed" });
      const issue = await db
        .select({ status: issues.status, executionRunId: issues.executionRunId, livenessEpoch: issues.livenessEpoch })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      expect(issue).toEqual({ status: "blocked", executionRunId: null, livenessEpoch: 1 });
    }, { timeout: 5_000 });

    const retryRuns = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(retryRuns).toHaveLength(0);
    const comments = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain(`forced ${runtime} master runtime reached a hard provider limit`);
  }, 20_000);

  it("parks an exhausted post-execution cooldown before generic recovery can queue", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const now = new Date();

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
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      responsibleUserId: "responsible-user",
      scheduledRetryAttempt: 6,
      scheduledRetryReason: MASTER_RUNTIME_ALL_LIMITED_RETRY_REASON,
      contextSnapshot: { issueId, wakeReason: MASTER_RUNTIME_ALL_LIMITED_RETRY_REASON },
      updatedAt: now,
      createdAt: now,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stop after the cooldown retry budget is exhausted",
      status: "in_progress",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      executionRunId: runId,
      executionAgentNameKey: "claudecoder",
      executionLockedAt: now,
    });
    await instanceSettingsService(db).updateExperimental({
      masterRuntimeFailover: {
        ...DEFAULT_MASTER_RUNTIME_FAILOVER,
        codexLimitedUntil: new Date(now.getTime() + 60 * 60 * 1_000).toISOString(),
      },
    });
    adapterExecute.mockResolvedValueOnce({
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: "You've hit your usage limit; try again later.",
      errorCode: "provider_quota",
      retryNotBefore: new Date(now.getTime() + 2 * 60 * 60 * 1_000).toISOString(),
      resultJson: { stopReason: "provider_quota" },
    });

    const heartbeat = heartbeatService(db);
    await heartbeat.resumeQueuedRuns();
    await vi.waitFor(async () => {
      expect(await heartbeat.getRun(runId)).toMatchObject({ status: "failed" });
      const issue = await db
        .select({ status: issues.status, executionRunId: issues.executionRunId, livenessEpoch: issues.livenessEpoch })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      expect(issue).toEqual({ status: "blocked", executionRunId: null, livenessEpoch: 1 });
    }, { timeout: 5_000 });

    const runs = await db
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.companyId, companyId));
    expect(runs).toEqual([{ id: runId, status: "failed" }]);
    const comments = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("automatic cooldown retries are exhausted");
    expect(adapterExecute).toHaveBeenCalledTimes(1);
  }, 20_000);
});
