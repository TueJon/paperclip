/**
 * Regression test for onSpawn forwarding in the hermes-local adapter.
 *
 * Ensures ctx.onSpawn is forwarded to the shared execution-target runner so the orphan
 * reaper can track live child processes by PID, preventing false-positive
 * reaps on runs whose updatedAt becomes stale.
 *
 * @see https://github.com/paperclipai/paperclip/issues/8723
 */

import { describe, expect, it, vi, beforeEach } from "vitest";

// Mock the adapter-utils execution-target module that execute.ts imports from.
// We intercept the shared runner so we can inspect its opts without spawning
// a real child process.
vi.mock("@paperclipai/adapter-utils/execution-target", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/execution-target")>();
  return {
    ...actual,
    runAdapterExecutionTargetProcess: vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
    })),
  };
});

// Mock fs and path resolution to avoid real file reads in execute()
vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(async () => ""),
  writeFile: vi.fn(async () => undefined),
  mkdir: vi.fn(async () => undefined),
  rm: vi.fn(async () => undefined),
  access: vi.fn(async () => undefined),
  readdir: vi.fn(async () => []),
  stat: vi.fn(async () => ({ isFile: () => true, isDirectory: () => false })),
}));

import { execute } from "./execute.js";
import * as executionTargetUtils from "@paperclipai/adapter-utils/execution-target";

function makeCtx(overrides: Record<string, unknown> = {}) {
  const onSpawn = vi.fn(async () => undefined);
  return {
    ctx: {
      runId: "test-run-1",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Hermes",
        adapterType: "hermes_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        command: "/usr/bin/hermes",
        timeoutSec: 60,
        graceSec: 5,
        ...overrides,
      },
      context: {
        issueId: "issue-1",
        wakeReason: "manual",
        paperclipWake: null,
      },
      onLog: vi.fn(async () => undefined),
      onMeta: vi.fn(async () => undefined),
      onSpawn,
    } satisfies Record<string, unknown>,
    onSpawn,
  };
}

describe("hermes-local adapter onSpawn forwarding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("forwards ctx.onSpawn to the shared execution-target runner", async () => {
    const { ctx, onSpawn } = makeCtx();

    // execute() will call runAdapterExecutionTargetProcess internally.
    // We expect it to propagate ctx.onSpawn.
    // Because we mocked the shared runner, the actual child doesn't spawn,
    // but we can verify it was called with onSpawn.
    try {
      await execute(ctx as any);
    } catch {
      // execute may fail due to missing hermes binary / env — that's OK,
      // we only care that the shared runner was called with onSpawn.
    }

    const mocked = vi.mocked(executionTargetUtils.runAdapterExecutionTargetProcess);
    expect(mocked.mock.calls.length).toBeGreaterThan(0);
    const lastCall = mocked.mock.calls[mocked.mock.calls.length - 1];
    const opts = lastCall[4] as unknown as Record<string, unknown>;
    expect(opts.onSpawn).toBe(onSpawn);
  });

  it("shared execution-target opts type includes onSpawn", () => {
    // Type-level assertion: if onSpawn were removed from the type,
    // this file would fail to compile. The runtime test above catches
    // the behavioral case; this documents the contract.
    const opts: Parameters<typeof executionTargetUtils.runAdapterExecutionTargetProcess>[4] = {
      cwd: "/tmp",
      env: {},
      timeoutSec: 60,
      graceSec: 5,
      onLog: async () => undefined,
      onSpawn: async () => undefined,
    };
    expect(opts.onSpawn).toBeDefined();
  });

  it("routes required API reachability checks through the shared execution-target boundary", async () => {
    const { ctx } = makeCtx();
    (ctx.context as Record<string, unknown>).paperclipApiPreflight = { required: true };
    (ctx as Record<string, unknown>).executionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "test-sandbox",
      remoteCwd: "/workspace",
      runner: { execute: vi.fn() },
    };

    await execute(ctx as any);

    const mocked = vi.mocked(executionTargetUtils.runAdapterExecutionTargetProcess);
    expect(mocked).toHaveBeenCalledTimes(1);
    expect(mocked.mock.calls[0]?.[1]).toMatchObject({
      kind: "remote",
      transport: "sandbox",
      providerKey: "test-sandbox",
    });
    expect(mocked.mock.calls[0]?.[4]).toMatchObject({
      paperclipApiPreflight: {
        expectedAgentId: "agent-1",
      },
    });
  });

  it("does not retry or bypass the shared boundary when API preflight fails", async () => {
    const { ctx } = makeCtx();
    (ctx.context as Record<string, unknown>).paperclipApiPreflight = { required: true };
    const preflightError = new executionTargetUtils.PaperclipApiPreflightError({
      code: "paperclip_api_unreachable",
      classification: "unreachable",
      message: "Paperclip API preflight failed before executor launch.",
    });
    const mocked = vi.mocked(executionTargetUtils.runAdapterExecutionTargetProcess);
    mocked.mockRejectedValueOnce(preflightError);

    await expect(execute(ctx as any)).rejects.toBe(preflightError);
    expect(mocked).toHaveBeenCalledTimes(1);
    expect(mocked.mock.calls[0]?.[4]).toMatchObject({
      paperclipApiPreflight: {
        expectedAgentId: "agent-1",
      },
    });
  });

  it("does not inherit PAPERCLIP_API_KEY without a harness token", async () => {
    const previousApiKey = process.env.PAPERCLIP_API_KEY;
    process.env.PAPERCLIP_API_KEY = "parent-process-key";

    try {
      const { ctx } = makeCtx();
      await execute(ctx as any);

      // This suite mocks the shared execution-target boundary (not
      // server-utils), so assert on the env handed to that boundary — it is
      // what runChildProcess receives downstream.
      const mocked = vi.mocked(executionTargetUtils.runAdapterExecutionTargetProcess);
      const lastCall = mocked.mock.calls[mocked.mock.calls.length - 1];
      const opts = lastCall?.[4] as { env: Record<string, string> };
      expect(opts.env.PAPERCLIP_API_KEY).toBeUndefined();
    } finally {
      if (previousApiKey === undefined) delete process.env.PAPERCLIP_API_KEY;
      else process.env.PAPERCLIP_API_KEY = previousApiKey;
    }
  });
});
