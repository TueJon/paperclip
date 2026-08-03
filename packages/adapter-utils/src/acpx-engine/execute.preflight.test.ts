import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const executionTargetMocks = vi.hoisted(() => ({
  preflight: vi.fn(),
  startPaperclipBridge: vi.fn(),
  startProcessSessionBridge: vi.fn(),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@paperclipai/adapter-utils/execution-target")
  >();
  return {
    ...actual,
    preflightPaperclipApiReachability: executionTargetMocks.preflight,
    startAdapterExecutionTargetPaperclipBridge:
      executionTargetMocks.startPaperclipBridge,
    startAdapterExecutionTargetProcessSessionBridge:
      executionTargetMocks.startProcessSessionBridge,
  };
});

import { PaperclipApiPreflightError } from "@paperclipai/adapter-utils/execution-target";
import { createAcpxEngineExecutor } from "./execute.js";

const tempRoots: string[] = [];

afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(
    tempRoots.splice(0).map((root) =>
      fs.rm(root, { recursive: true, force: true }),
    ),
  );
});

describe("ACPX Paperclip API preflight cleanup", () => {
  it("stops an already-started sandbox API bridge when preflight fails", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "paperclip-acpx-preflight-"),
    );
    tempRoots.push(root);
    const stopPaperclipBridge = vi.fn(async () => {});
    const stopProcessSessionBridge = vi.fn(async () => {});
    executionTargetMocks.startProcessSessionBridge.mockResolvedValue({
      agentCommand: "/tmp/agent-proxy",
      stop: stopProcessSessionBridge,
    });
    executionTargetMocks.startPaperclipBridge.mockResolvedValue({
      env: {
        PAPERCLIP_API_URL: "http://127.0.0.1:43100",
        PAPERCLIP_API_KEY: "bridge-token",
      },
      stop: stopPaperclipBridge,
    });
    const preflightError = new PaperclipApiPreflightError({
      code: "paperclip_api_unreachable",
      classification: "unreachable",
      message: "Paperclip API preflight failed before executor launch.",
    });
    executionTargetMocks.preflight.mockRejectedValue(preflightError);

    const execute = createAcpxEngineExecutor({
      createRuntime: vi.fn(() => {
        throw new Error("runtime must not start after a failed preflight");
      }),
    });

    await expect(
      execute({
        runId: "run-preflight-cleanup",
        agent: { id: "agent-1", companyId: "company-1" },
        runtime: {},
        config: {
          agent: "custom",
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          cwd: root,
        },
        context: {
          paperclipApiPreflight: { required: true },
        },
        authToken: "run-jwt",
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "test-sandbox",
          remoteCwd: "/workspace",
          // Upstream's bring-up stages the workspace through the runner before
          // the bridges start, so the runner must return a real exec result.
          runner: {
            execute: vi.fn(async () => ({
              exitCode: 0,
              signal: null,
              timedOut: false,
              stdout: "",
              stderr: "",
              pid: null,
              startedAt: new Date().toISOString(),
            })),
          },
        },
        onLog: async () => {},
        onMeta: async () => {},
      } as never),
    ).rejects.toBe(preflightError);

    expect(executionTargetMocks.startPaperclipBridge).toHaveBeenCalledTimes(1);
    expect(executionTargetMocks.preflight).toHaveBeenCalledTimes(1);
    // Upstream brings both sandbox bridges up concurrently, so the preflight now
    // runs after they settle rather than between them. What matters is unchanged:
    // the run fails before the executor launches and every started bridge stops.
    expect(executionTargetMocks.startProcessSessionBridge).toHaveBeenCalledTimes(1);
    expect(stopPaperclipBridge).toHaveBeenCalledTimes(1);
    expect(stopProcessSessionBridge).toHaveBeenCalledTimes(1);
  });
});
