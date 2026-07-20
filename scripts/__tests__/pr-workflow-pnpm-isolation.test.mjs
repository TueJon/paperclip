import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const workflow = readFileSync(path.join(repoRoot, ".github/workflows/pr.yml"), "utf8");

test("PR jobs isolate pnpm setup and store paths in runner temporary storage", () => {
  const pnpmSetupSteps = workflow.match(/uses: pnpm\/action-setup@v6/g) ?? [];
  const pnpmDestinations = workflow.match(/dest: \$\{\{ runner\.temp \}\}\/setup-pnpm\/\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}-.+/g) ?? [];
  const pnpmStoreDirectories = workflow.match(/NPM_CONFIG_STORE_DIR=\$RUNNER_TEMP\/pnpm-store\/\$GITHUB_RUN_ID-\$GITHUB_RUN_ATTEMPT-.+/g) ?? [];
  const disabledImplicitInstalls = workflow.match(/run_install: false/g) ?? [];

  assert.ok(pnpmSetupSteps.length > 0, "PR workflow should configure pnpm");
  assert.equal(pnpmDestinations.length, pnpmSetupSteps.length);
  assert.equal(pnpmStoreDirectories.length, pnpmSetupSteps.length);
  assert.equal(disabledImplicitInstalls.length, pnpmSetupSteps.length);
  assert.equal(new Set(pnpmDestinations).size, pnpmDestinations.length);
  assert.equal(new Set(pnpmStoreDirectories).size, pnpmStoreDirectories.length);
  assert.doesNotMatch(workflow, /NPM_CONFIG_STORE_DIR: \$\{\{ runner\.temp \}\}/);
});
