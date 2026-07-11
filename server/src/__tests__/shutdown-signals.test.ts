import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.join(here, "..", "..");
const helperPath = path.join(here, "..", "shutdown-signals.ts");

/**
 * Reproduces the TWX-1554 shutdown pre-emption in a child process:
 * embedded-postgres registers async-exit-hook at module load, whose SIGTERM
 * listener calls process.exit(143) ahead of the server's graceful shutdown
 * handler. With claimShutdownSignals() the server's handler is the only
 * listener left and controls the exit.
 */
async function runShutdownChild(claimSignals: boolean): Promise<{
  code: number | null;
  stdout: string;
}> {
  const script = [
    'await import("embedded-postgres");',
    claimSignals
      ? `const { claimShutdownSignals } = await import(${JSON.stringify(pathToImport(helperPath))});\nclaimShutdownSignals();`
      : "",
    'process.once("SIGTERM", () => {',
    '  console.log("graceful-shutdown-ran");',
    "  setTimeout(() => process.exit(0), 50);",
    "});",
    'process.kill(process.pid, "SIGTERM");',
    "setInterval(() => {}, 1000);",
  ].join("\n");

  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    {
      cwd: serverRoot,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });
  const [code] = (await once(child, "exit")) as [number | null];
  return { code, stdout };
}

function pathToImport(filePath: string): string {
  return `file://${filePath}`;
}

describe("claimShutdownSignals", () => {
  it("lets the graceful shutdown handler control the exit despite embedded-postgres's exit hook", async () => {
    const { code, stdout } = await runShutdownChild(true);
    expect(stdout).toContain("graceful-shutdown-ran");
    expect(code).toBe(0);
  }, 30_000);

  it("without the claim, embedded-postgres's exit hook pre-empts the handler (guards test validity)", async () => {
    const { code } = await runShutdownChild(false);
    expect(code).toBe(143);
  }, 30_000);
});
