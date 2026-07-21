import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  assertCheckoutOwner: vi.fn(),
  update: vi.fn(),
  addComment: vi.fn(),
  getDependencyReadiness: vi.fn(),
  getCurrentScheduledRetry: vi.fn(),
  findMentionedAgents: vi.fn(),
  listWakeableBlockedDependents: vi.fn(),
  getWakeableParentAfterChildCompletion: vi.fn(),
  consumeCheckoutRevocationGrace: vi.fn(),
  listComments: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  decide: vi.fn(),
  hasPermission: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(async () => undefined),
  reportRunActivity: vi.fn(async () => undefined),
  getRun: vi.fn(async () => null),
  getActiveRunForAgent: vi.fn(async () => null),
  cancelRun: vi.fn(async () => null),
}));

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  list: vi.fn(),
  resolveByReference: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn(async () => undefined));
const mockTxInsertValues = vi.hoisted(() => vi.fn(async () => undefined));
const mockTxInsert = vi.hoisted(() => vi.fn(() => ({ values: mockTxInsertValues })));
const mockTx = vi.hoisted(() => ({
  insert: mockTxInsert,
}));
const mockDbSelectOrderBy = vi.hoisted(() => vi.fn(async () => []));
const mockDbSelectWhere = vi.hoisted(() => vi.fn(() => ({
  orderBy: mockDbSelectOrderBy,
  then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
    Promise.resolve([]).then(onFulfilled, onRejected),
})));
const mockDbSelectFrom = vi.hoisted(() => vi.fn(() => ({ where: mockDbSelectWhere })));
const mockDbSelect = vi.hoisted(() => vi.fn(() => ({ from: mockDbSelectFrom })));
const mockDb = vi.hoisted(() => ({
  select: mockDbSelect,
  transaction: vi.fn(async (fn: (tx: typeof mockTx) => Promise<unknown>) => fn(mockTx)),
}));
const mockFeedbackService = vi.hoisted(() => ({
  listIssueVotesForUser: vi.fn(async () => []),
  saveIssueVote: vi.fn(async () => ({ vote: null, consentEnabledNow: false, sharingEnabled: false })),
}));
const mockInstanceSettingsService = vi.hoisted(() => ({
  get: vi.fn(async () => ({
    id: "instance-settings-1",
    general: {
      censorUsernameInLogs: false,
      feedbackDataSharingPreference: "prompt",
    },
  })),
  listCompanyIds: vi.fn(async () => ["company-1"]),
}));
const mockRoutineService = vi.hoisted(() => ({
  syncRunStatusForIssue: vi.fn(async () => undefined),
}));
const mockIssueThreadInteractionService = vi.hoisted(() => ({
  expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
  expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
}));
const mockIssueRecoveryActionService = vi.hoisted(() => ({
  getActiveForIssue: vi.fn(async () => null),
}));
const mockIssueTreeControlService = vi.hoisted(() => ({
  getActivePauseHoldGate: vi.fn(async () => null),
}));
const mockExternalObjectService = vi.hoisted(() => ({
  syncCommentSafely: vi.fn(async () => undefined),
  syncIssueSafely: vi.fn(async () => undefined),
}));

vi.mock("@paperclipai/shared/telemetry", () => ({
  trackAgentTaskCompleted: vi.fn(),
  trackErrorHandlerCrash: vi.fn(),
}));

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: vi.fn(() => ({ track: vi.fn() })),
}));

vi.mock("../services/access.js", () => ({
  accessService: () => mockAccessService,
}));

vi.mock("../services/activity-log.js", () => ({
  logActivity: mockLogActivity,
}));

vi.mock("../services/agents.js", () => ({
  agentService: () => mockAgentService,
}));

vi.mock("../services/feedback.js", () => ({
  feedbackService: () => mockFeedbackService,
}));

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => mockHeartbeatService,
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => mockInstanceSettingsService,
}));

vi.mock("../services/issues.js", () => ({
  issueService: () => mockIssueService,
}));

vi.mock("../services/routines.js", () => ({
  routineService: () => mockRoutineService,
}));

vi.mock("../services/index.js", () => ({
  companyService: () => ({
    getById: vi.fn(async () => ({ id: "company-1", attachmentMaxBytes: 10 * 1024 * 1024 })),
  }),
  companySkillService: () => ({
    completeTestRunForIssue: vi.fn(async () => null),
    markTestRunRunning: vi.fn(async () => undefined),
    listRuntimeSkillEntries: vi.fn(async () => []),
  }),
  accessService: () => mockAccessService,
  agentService: () => mockAgentService,
  documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
  documentService: () => ({}),
  executionWorkspaceService: () => ({}),
  feedbackService: () => mockFeedbackService,
  goalService: () => ({}),
  heartbeatService: () => mockHeartbeatService,
  instanceSettingsService: () => mockInstanceSettingsService,
  issueApprovalService: () => ({}),
  issueRecoveryActionService: () => mockIssueRecoveryActionService,
  issueReferenceService: () => ({
    deleteDocumentSource: async () => undefined,
    diffIssueReferenceSummary: () => ({
      addedReferencedIssues: [],
      removedReferencedIssues: [],
      currentReferencedIssues: [],
    }),
    emptySummary: () => ({ outbound: [], inbound: [] }),
    listIssueReferenceSummary: async () => ({ outbound: [], inbound: [] }),
    syncComment: async () => undefined,
    syncDocument: async () => undefined,
    syncIssue: async () => undefined,
  }),
  issueService: () => mockIssueService,
  issueThreadInteractionService: () => mockIssueThreadInteractionService,
  issueTreeControlService: () => mockIssueTreeControlService,
  logActivity: mockLogActivity,
  projectService: () => ({}),
  routineService: () => mockRoutineService,
  workProductService: () => ({}),
}));

vi.mock("../services/external-objects.js", () => ({
  externalObjectService: () => mockExternalObjectService,
}));

function createApp() {
  const app = express();
  app.use(express.json());
  return app;
}

async function installActor(app: express.Express, actor?: Record<string, unknown>) {
  const [{ issueRoutes }, { errorHandler }] = await Promise.all([
    import("../routes/issues.js"),
    import("../middleware/index.js"),
  ]);
  app.use((req, _res, next) => {
    (req as any).actor = actor ?? {
      type: "board",
      userId: "local-board",
      companyIds: ["company-1"],
      source: "local_implicit",
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", issueRoutes(mockDb as any, {} as any));
  app.use(errorHandler);
  return app;
}


function makeIssue(status: "todo" | "done" | "blocked" | "cancelled" | "in_progress") {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    companyId: "company-1",
    status,
    assigneeAgentId: "22222222-2222-4222-8222-222222222222",
    assigneeUserId: null,
    createdByUserId: "local-board",
    identifier: "PAP-580",
    title: "Comment reopen default",
  };
}



// TWX-1313: a mid-run reassignment revokes the running agent's write access.
// The originating run keeps a narrow grace — comments still post, and denied
// PATCHes are preserved as a visible system-notice comment instead of being
// silently discarded.
describe.sequential("issue checkout revocation grace routes (TWX-1313)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIssueService.consumeCheckoutRevocationGrace.mockReset();
    mockIssueService.consumeCheckoutRevocationGrace.mockResolvedValue(false);
    mockIssueService.listComments.mockReset();
    mockIssueService.listComments.mockResolvedValue([]);
    mockIssueService.getById.mockReset();
    mockIssueService.assertCheckoutOwner.mockReset();
    mockIssueService.update.mockReset();
    mockIssueService.addComment.mockReset();
    mockIssueService.getDependencyReadiness.mockReset();
    mockIssueService.getCurrentScheduledRetry.mockReset();
    mockIssueService.findMentionedAgents.mockReset();
    mockIssueService.listWakeableBlockedDependents.mockReset();
    mockIssueService.getWakeableParentAfterChildCompletion.mockReset();
    mockAccessService.canUser.mockReset();
    mockAccessService.decide.mockReset();
    mockAccessService.hasPermission.mockReset();
    mockHeartbeatService.wakeup.mockReset();
    mockHeartbeatService.reportRunActivity.mockReset();
    mockHeartbeatService.getRun.mockReset();
    mockHeartbeatService.getActiveRunForAgent.mockReset();
    mockHeartbeatService.cancelRun.mockReset();
    mockAgentService.getById.mockReset();
    mockAgentService.list.mockReset();
    mockAgentService.resolveByReference.mockReset();
    mockLogActivity.mockReset();
    mockFeedbackService.listIssueVotesForUser.mockReset();
    mockFeedbackService.saveIssueVote.mockReset();
    mockInstanceSettingsService.get.mockReset();
    mockInstanceSettingsService.listCompanyIds.mockReset();
    mockRoutineService.syncRunStatusForIssue.mockReset();
    mockIssueRecoveryActionService.getActiveForIssue.mockReset();
    mockIssueTreeControlService.getActivePauseHoldGate.mockReset();
    mockExternalObjectService.syncCommentSafely.mockReset();
    mockExternalObjectService.syncIssueSafely.mockReset();
    mockTxInsertValues.mockReset();
    mockTxInsert.mockReset();
    mockDbSelect.mockReset();
    mockDbSelectFrom.mockReset();
    mockDbSelectWhere.mockReset();
    mockDbSelectOrderBy.mockReset();
    mockDb.transaction.mockReset();
    mockTxInsertValues.mockResolvedValue(undefined);
    mockTxInsert.mockImplementation(() => ({ values: mockTxInsertValues }));
    mockDbSelectOrderBy.mockResolvedValue([]);
    mockDbSelectWhere.mockImplementation(() => ({
      orderBy: mockDbSelectOrderBy,
      then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve([]).then(onFulfilled, onRejected),
    }));
    mockDbSelectFrom.mockImplementation(() => ({ where: mockDbSelectWhere }));
    mockDbSelect.mockImplementation(() => ({ from: mockDbSelectFrom }));
    mockDb.transaction.mockImplementation(async (fn: (tx: typeof mockTx) => Promise<unknown>) => fn(mockTx));
    mockHeartbeatService.wakeup.mockResolvedValue(undefined);
    mockHeartbeatService.reportRunActivity.mockResolvedValue(undefined);
    mockHeartbeatService.getRun.mockResolvedValue(null);
    mockHeartbeatService.getActiveRunForAgent.mockResolvedValue(null);
    mockHeartbeatService.cancelRun.mockResolvedValue(null);
    mockExternalObjectService.syncCommentSafely.mockResolvedValue(undefined);
    mockExternalObjectService.syncIssueSafely.mockResolvedValue(undefined);
    mockLogActivity.mockResolvedValue(undefined);
    mockFeedbackService.listIssueVotesForUser.mockResolvedValue([]);
    mockFeedbackService.saveIssueVote.mockResolvedValue({
      vote: null,
      consentEnabledNow: false,
      sharingEnabled: false,
    });
    mockInstanceSettingsService.get.mockResolvedValue({
      id: "instance-settings-1",
      general: {
        censorUsernameInLogs: false,
        feedbackDataSharingPreference: "prompt",
      },
    });
    mockInstanceSettingsService.listCompanyIds.mockResolvedValue(["company-1"]);
    mockRoutineService.syncRunStatusForIssue.mockResolvedValue(undefined);
    mockIssueRecoveryActionService.getActiveForIssue.mockResolvedValue(null);
    mockIssueTreeControlService.getActivePauseHoldGate.mockResolvedValue(null);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-1",
      issueId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      body: "hello",
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: null,
      authorUserId: "local-board",
    });
    mockIssueService.findMentionedAgents.mockResolvedValue([]);
    mockIssueService.getDependencyReadiness.mockResolvedValue({
      issueId: "11111111-1111-4111-8111-111111111111",
      blockerIssueIds: [],
      unresolvedBlockerIssueIds: [],
      unresolvedBlockerCount: 0,
      allBlockersDone: true,
      isDependencyReady: true,
    });
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue(null);
    mockIssueService.listWakeableBlockedDependents.mockResolvedValue([]);
    mockIssueService.getWakeableParentAfterChildCompletion.mockResolvedValue(null);
    mockIssueService.assertCheckoutOwner.mockResolvedValue({ adoptedFromRunId: null });
    mockAccessService.canUser.mockResolvedValue(false);
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => {
      const allowed = input.action !== "tasks:manage_active_checkouts";
      return {
        allowed,
        action: input.action,
        reason: allowed ? "allow_explicit_grant" : "deny_missing_grant",
        explanation: allowed ? "Allowed by test grant." : "Missing active checkout override.",
      };
    });
    mockAccessService.hasPermission.mockResolvedValue(false);
    mockAgentService.getById.mockResolvedValue(null);
    mockAgentService.list.mockResolvedValue([
      {
        id: "22222222-2222-4222-8222-222222222222",
        reportsTo: null,
        permissions: { canCreateAgents: false },
      },
      {
        id: "44444444-4444-4444-8444-444444444444",
        reportsTo: null,
        permissions: { canCreateAgents: false },
      },
    ]);
    mockAgentService.resolveByReference.mockImplementation(async (_companyId: string, reference: string) => {
      if (reference === "ambiguous-codex") {
        return { ambiguous: true, agent: null };
      }
      if (reference === "missing-codex") {
        return { ambiguous: false, agent: null };
      }
      if (reference === "codexcoder") {
        return {
          ambiguous: false,
          agent: { id: "33333333-3333-4333-8333-333333333333" },
        };
      }
      return {
        ambiguous: false,
        agent: { id: reference },
      };
    });
  });

  const ISSUE_ID = "11111111-1111-4111-8111-111111111111";
  const REVOKED_AGENT_ID = "33333333-3333-4333-8333-333333333333";
  const REVOKED_RUN_ID = "55555555-5555-4555-8555-555555555555";

  // The revoked run's actor: a valid agent key whose run previously held the
  // issue checkout before a mid-run reassignment.
  function revokedRunActor() {
    return {
      type: "agent",
      agentId: REVOKED_AGENT_ID,
      companyId: "company-1",
      source: "agent_key",
      runId: REVOKED_RUN_ID,
    };
  }

  function denyBoundaryAccess() {
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
      allowed: false,
      action: input.action,
      reason: "deny_boundary",
      explanation: "Issue is outside this actor's authorization boundary.",
    }));
  }

  function mockPreservedComment(id = "comment-99") {
    mockIssueService.addComment.mockResolvedValue({
      id,
      issueId: ISSUE_ID,
      companyId: "company-1",
      body: "final work report",
      createdAt: new Date(),
      updatedAt: new Date(),
      authorAgentId: REVOKED_AGENT_ID,
      authorUserId: null,
    });
  }

  it("lets the revoked run post its comment despite the boundary denial", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("in_progress"));
    denyBoundaryAccess();
    mockIssueService.consumeCheckoutRevocationGrace.mockResolvedValue(true);
    mockPreservedComment("comment-1");

    const res = await request(await installActor(createApp(), revokedRunActor()))
      .post(`/api/issues/${ISSUE_ID}/comments`)
      .send({ body: "final work report" });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.consumeCheckoutRevocationGrace).toHaveBeenCalledWith(
      ISSUE_ID,
      REVOKED_AGENT_ID,
      REVOKED_RUN_ID,
    );
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      ISSUE_ID,
      "final work report",
      expect.objectContaining({ agentId: REVOKED_AGENT_ID, runId: REVOKED_RUN_ID }),
      expect.anything(),
    );
  });

  it("treats the grace as comment-only on closed issues (no reopen side effects)", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("done"));
    denyBoundaryAccess();
    mockIssueService.consumeCheckoutRevocationGrace.mockResolvedValue(true);
    mockPreservedComment("comment-1");

    const res = await request(await installActor(createApp(), revokedRunActor()))
      .post(`/api/issues/${ISSUE_ID}/comments`)
      .send({ body: "final work report" });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(mockIssueService.addComment).toHaveBeenCalled();
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("still denies comments from runs without a recorded revocation", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("in_progress"));
    denyBoundaryAccess();
    mockIssueService.consumeCheckoutRevocationGrace.mockResolvedValue(false);

    const res = await request(await installActor(createApp(), revokedRunActor()))
      .post(`/api/issues/${ISSUE_ID}/comments`)
      .send({ body: "final work report" });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Issue is outside this actor's authorization boundary");
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  it("preserves a boundary-denied PATCH from the revoked run as a visible comment", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("in_progress"));
    denyBoundaryAccess();
    mockIssueService.consumeCheckoutRevocationGrace.mockResolvedValue(true);
    mockPreservedComment("comment-99");

    const res = await request(await installActor(createApp(), revokedRunActor()))
      .patch(`/api/issues/${ISSUE_ID}`)
      .send({ status: "in_review", comment: "final work report" });

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toBe("Issue is outside this actor's authorization boundary");
    expect(res.body.details.midRunReassignment).toBe(true);
    expect(res.body.details.preservedCommentId).toBe("comment-99");
    expect(res.body.details.preservedCommentDeduped).toBe(false);
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      ISSUE_ID,
      "final work report",
      expect.objectContaining({ agentId: REVOKED_AGENT_ID, runId: REVOKED_RUN_ID }),
      expect.objectContaining({
        presentation: expect.objectContaining({ kind: "system_notice", tone: "warning" }),
        metadata: expect.objectContaining({
          sourceRunId: REVOKED_RUN_ID,
          sections: [
            expect.objectContaining({
              rows: expect.arrayContaining([
                expect.objectContaining({ type: "run_link", runId: REVOKED_RUN_ID }),
                expect.objectContaining({ type: "key_value", label: "status", value: "in_review" }),
              ]),
            }),
          ],
        }),
      }),
    );
  });

  it("preserves a checked-out-by-another-agent PATCH (409) from the revoked run", async () => {
    // Boundary access allowed (beforeEach default), but the issue is assigned
    // to and checked out by the new agent.
    mockIssueService.getById.mockResolvedValue(makeIssue("in_progress"));
    mockIssueService.consumeCheckoutRevocationGrace.mockResolvedValue(true);
    mockPreservedComment("comment-99");

    const res = await request(await installActor(createApp(), revokedRunActor()))
      .patch(`/api/issues/${ISSUE_ID}`)
      .send({ status: "in_review", comment: "final work report" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error).toBe("Issue is checked out by another agent");
    expect(res.body.details.midRunReassignment).toBe(true);
    expect(res.body.details.preservedCommentId).toBe("comment-99");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).toHaveBeenCalled();
  });

  it("preserves peer PATCH denials from runs without a recorded revocation", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("in_progress"));
    mockIssueService.consumeCheckoutRevocationGrace.mockResolvedValue(false);

    const res = await request(await installActor(createApp(), revokedRunActor()))
      .patch(`/api/issues/${ISSUE_ID}`)
      .send({ status: "in_review", comment: "final work report" });

    expect(res.status).toBe(409);
    expect(res.body.details?.midRunReassignment).toBeUndefined();
    expect(res.body.details).toMatchObject({
      deniedPeerWrite: true,
      preservedCommentId: "comment-1",
      preservedCommentDeduped: false,
    });
    expect(mockIssueService.addComment).toHaveBeenCalledWith(
      ISSUE_ID,
      "final work report",
      expect.objectContaining({ agentId: REVOKED_AGENT_ID, runId: REVOKED_RUN_ID }),
      expect.objectContaining({
        presentation: expect.objectContaining({ kind: "system_notice", tone: "warning" }),
      }),
    );
  });

  it("dedupes repeated captures of the same rejected work report", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue("in_progress"));
    mockIssueService.consumeCheckoutRevocationGrace.mockResolvedValue(true);
    mockIssueService.listComments.mockResolvedValue([
      { id: "comment-77", createdByRunId: REVOKED_RUN_ID, body: "final work report" },
    ]);

    const res = await request(await installActor(createApp(), revokedRunActor()))
      .patch(`/api/issues/${ISSUE_ID}`)
      .send({ status: "in_review", comment: "final work report" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details.preservedCommentId).toBe("comment-77");
    expect(res.body.details.preservedCommentDeduped).toBe(true);
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });
});
