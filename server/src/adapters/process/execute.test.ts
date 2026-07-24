import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { execute } from "./execute.js";

const ORIGINAL_PAPERCLIP_API_URL = process.env.PAPERCLIP_API_URL;
const ORIGINAL_PAPERCLIP_API_KEY = process.env.PAPERCLIP_API_KEY;

afterEach(() => {
  if (ORIGINAL_PAPERCLIP_API_URL === undefined) delete process.env.PAPERCLIP_API_URL;
  else process.env.PAPERCLIP_API_URL = ORIGINAL_PAPERCLIP_API_URL;
  if (ORIGINAL_PAPERCLIP_API_KEY === undefined) delete process.env.PAPERCLIP_API_KEY;
  else process.env.PAPERCLIP_API_KEY = ORIGINAL_PAPERCLIP_API_KEY;
});

describe("process adapter API preflight", () => {
  it("does not let a conflicting ambient Paperclip key authenticate the preflight", async () => {
    let requestCount = 0;
    const server = createServer((request, response) => {
      requestCount += 1;
      expect(request.headers.authorization).toBe("Bearer ambient-wrong-agent-key");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: "ambient-agent" }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not expose a port");

    process.env.PAPERCLIP_API_URL = `http://127.0.0.1:${address.port}`;
    process.env.PAPERCLIP_API_KEY = "ambient-wrong-agent-key";

    try {
      const error = await execute({
        runId: "process-preflight-ambient-key",
        agent: {
          id: "expected-agent",
          companyId: "company-1",
          name: "Process Agent",
          adapterType: "process",
          adapterConfig: {},
        },
        runtime: {
          sessionId: null,
          sessionParams: null,
          sessionDisplayId: null,
          taskKey: null,
        },
        config: {
          command: process.execPath,
          args: ["--version"],
        },
        context: {
          paperclipApiPreflight: { required: true },
        },
        onLog: async () => {},
      }).catch((caught: unknown) => caught);

      expect(error).toMatchObject({
        name: "PaperclipApiPreflightError",
        code: "paperclip_api_preflight_failed",
        classification: "missing_configuration",
      });
      expect(requestCount).toBe(0);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });
});
