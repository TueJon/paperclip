import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function readWorkflow(name) {
  return readFileSync(path.join(repoRoot, ".github/workflows", name), "utf8");
}

const ciRunner = "runs-on: [self-hosted, Linux, X64, paperclip-ci]";
const dockerRunner = "runs-on: [self-hosted, Linux, X64, paperclip-docker]";

function readJobs(workflowName) {
  const lines = readWorkflow(workflowName).split("\n");
  const jobsStart = lines.findIndex((line) => line === "jobs:");
  assert.notEqual(jobsStart, -1, `${workflowName} has no jobs section`);

  const jobs = [];
  let currentJob = null;
  for (const line of lines.slice(jobsStart + 1)) {
    if (line.length > 0 && !line.startsWith(" ")) break;
    const jobMatch = line.match(/^  ([a-zA-Z0-9_-]+):\s*$/);
    if (jobMatch) {
      currentJob = { name: jobMatch[1], lines: [] };
      jobs.push(currentJob);
    } else if (currentJob) {
      currentJob.lines.push(line);
    }
  }
  return jobs;
}

test("release workflow delegates stable and canary verification to the reusable workflow", () => {
  const releaseWorkflow = readWorkflow("release.yml");

  assert.match(
    releaseWorkflow,
    /verify_canary:\n\s+if: github\.event_name == 'push'\n\s+uses: \.\/\.github\/workflows\/release-verify\.yml\n\s+with:\n\s+ref: \$\{\{ github\.sha \}\}/,
  );
  assert.match(
    releaseWorkflow,
    /verify_stable:\n\s+if: github\.event_name == 'workflow_dispatch'\n\s+uses: \.\/\.github\/workflows\/release-verify\.yml\n\s+with:\n\s+ref: \$\{\{ inputs\.source_ref \}\}/,
  );
  assert.doesNotMatch(releaseWorkflow, /verify_(?:canary|stable):[\s\S]*?pnpm test:run(?:\n|$)/);
});

test("release verify workflow covers the same split test surface as stable PR verification", () => {
  const verifyWorkflow = readWorkflow("release-verify.yml");

  assert.match(verifyWorkflow, /workflow_call:/);
  assert.match(verifyWorkflow, /node \.\/scripts\/release-package-map\.mjs check/);
  assert.match(verifyWorkflow, /pnpm -r typecheck/);
  assert.match(verifyWorkflow, /pnpm build/);

  for (const group of ["general-server", "general-workspaces-a", "general-workspaces-b"]) {
    assert.match(verifyWorkflow, new RegExp(`group: ${group}`));
  }

  for (const shardIndex of [0, 1, 2]) {
    assert.match(
      verifyWorkflow,
      new RegExp(`group: general-server[\\s\\S]*?shard_index: ${shardIndex}[\\s\\S]*?shard_count: 3`),
    );
  }

  for (const shardIndex of [0, 1, 2, 3]) {
    assert.match(verifyWorkflow, new RegExp(`shard_index: ${shardIndex}[\\s\\S]*?shard_count: 4`));
  }

  assert.match(verifyWorkflow, /pnpm test:run:general -- --group/);
  assert.match(verifyWorkflow, /pnpm test:run:serialized -- --shard-index/);
});

test("self-hosted workflows isolate host state and privileged lanes", () => {
  const prWorkflow = readWorkflow("pr.yml");
  const dockerWorkflow = readWorkflow("docker.yml");

  assert.doesNotMatch(prWorkflow, /~\/\.paperclip|\/home\/vd/);
  assert.match(
    dockerWorkflow,
    /uses: docker\/setup-qemu-action@v3[\s\S]*uses: docker\/setup-buildx-action@v4/,
  );

  for (const workflowName of ["e2e.yml", "pr.yml", "release-smoke.yml", "storybook-visual.yml"]) {
    assert.match(readWorkflow(workflowName), /group: paperclip-browser-vd-fw/);
  }
});

test("browser workflows remove generated test state from reusable runner worktrees", () => {
  const expectedArtifactDirectories = {
    "e2e.yml": ["test-results", "tests/e2e/playwright-report", "tests/e2e/test-results"],
    "pr.yml": ["test-results", "tests/e2e/playwright-report", "tests/e2e/test-results"],
    "release-smoke.yml": [
      "test-results",
      "tests/release-smoke/playwright-report",
      "tests/release-smoke/test-results",
    ],
    "storybook-visual.yml": [
      "test-results",
      "tests/storybook-visual/playwright-report",
      "tests/storybook-visual/test-results",
    ],
  };

  for (const [workflowName, artifactDirectories] of Object.entries(expectedArtifactDirectories)) {
    const workflow = readWorkflow(workflowName);
    assert.match(
      workflow,
      /- name: Remove runner test artifacts\n\s+if: always\(\)\n\s+run: \|/,
      `${workflowName} must clean generated test state even when an earlier step fails`,
    );
    for (const artifactDirectory of artifactDirectories) {
      assert.match(
        workflow,
        new RegExp(`\\$GITHUB_WORKSPACE/${artifactDirectory.replaceAll("/", "\\/")}`),
        `${workflowName} must clean ${artifactDirectory}`,
      );
    }
  }
});

test("every workflow job uses the dedicated Paperclip self-hosted runners", () => {
  const workflowDirectory = path.join(repoRoot, ".github", "workflows");
  const workflowNames = readdirSync(workflowDirectory).filter((name) => /\.ya?ml$/.test(name));

  for (const workflowName of workflowNames) {
    const workflow = readWorkflow(workflowName);
    const expectedRunner = ["agent-runtime-images.yml", "docker.yml", "release-smoke.yml"].includes(
      workflowName,
    )
      ? dockerRunner
      : ciRunner;

    for (const job of readJobs(workflowName)) {
      const reusableWorkflow = job.lines.find((line) => /^    uses:\s*/.test(line));
      if (reusableWorkflow) {
        assert.match(
          reusableWorkflow,
          /^    uses: \.\/\.github\/workflows\/.+\.ya?ml$/,
          `${workflowName}:${job.name} delegates to a non-local workflow`,
        );
        continue;
      }

      const runnerAssignments = job.lines.filter((line) => /^    runs-on:/.test(line));
      assert.equal(runnerAssignments.length, 1, `${workflowName}:${job.name} must declare one runner`);
      assert.equal(
        runnerAssignments[0].trim(),
        expectedRunner,
        `${workflowName}:${job.name} uses the wrong Paperclip runner pool`,
      );
    }

    const pnpmSetupCount = workflow.match(/uses: pnpm\/action-setup@[^\s]+/g)?.length ?? 0;
    const isolatedPnpmDestinationCount =
      workflow.match(/dest: \$\{\{ runner\.temp \}\}\/setup-pnpm/g)?.length ?? 0;
    assert.equal(
      isolatedPnpmDestinationCount,
      pnpmSetupCount,
      `${workflowName} must isolate each pnpm install under runner.temp`,
    );
    assert.doesNotMatch(workflow, /^\s+cache: pnpm$/m, `${workflowName} must not cache a shared pnpm store`);
  }
});
