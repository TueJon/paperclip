import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const workflowPath = new URL('../../workflows/commitperclip-review.yml', import.meta.url);

test('commitperclip review checks out the pull request base branch', async () => {
  const workflow = await readFile(workflowPath, 'utf8');

  assert.match(
    workflow,
    /ref:\s*\$\{\{\s*github\.event\.pull_request\.base\.ref\s*\}\}/,
    'pull_request_target must check out the base branch, not a hardcoded branch or PR code'
  );
  assert.doesNotMatch(workflow, /ref:\s*master\b/);
});

test('dependency review uses pull_request_target event refs', async () => {
  const workflow = await readFile(workflowPath, 'utf8');
  const dependencyReviewStep = workflow.match(
    /- name: Dependency Review[\s\S]*?(?=\n\s*- name:|\n\s*jobs:|\n?$)/
  )?.[0];

  assert.ok(dependencyReviewStep, 'Dependency Review step should exist');
  assert.match(dependencyReviewStep, /base-ref:\s*\$\{\{\s*github\.event\.pull_request\.base\.sha\s*\}\}/);
  assert.match(dependencyReviewStep, /head-ref:\s*\$\{\{\s*github\.event\.pull_request\.head\.sha\s*\}\}/);
  assert.match(dependencyReviewStep, /\bcontinue-on-error:\s*true\b/);
  assert.match(dependencyReviewStep, /\bid:\s*dependency-review\b/);
});

test('commitperclip gates require a configured app key on the protected fork', async () => {
  const workflow = await readFile(workflowPath, 'utf8');
  const tokenCheckStep = workflow.match(
    /- name: Check commitperclip token availability[\s\S]*?(?=\n\s*- name:|\n\s*jobs:|\n?$)/
  )?.[0];

  assert.ok(tokenCheckStep, 'workflow should check for COMMITPERCLIP_KEY before generating a token');
  assert.match(tokenCheckStep, /available=false/);
  assert.match(tokenCheckStep, /COMMITPERCLIP_KEY:\s*\$\{\{\s*secrets\.COMMITPERCLIP_KEY\s*\}\}/);

  const missingKeyStep = workflow.match(
    /- name: Fail closed when protected fork key is unavailable[\s\S]*?(?=\n\s*- name:|\n\s*jobs:|\n?$)/
  )?.[0];
  assert.ok(missingKeyStep, 'protected fork should fail rather than satisfy review by skipping');
  assert.match(missingKeyStep, /steps\.commitperclip-key\.outputs\.available != 'true'/);
  assert.match(missingKeyStep, /github\.repository == 'tue-Jonas\/paperclip'/);
  assert.match(missingKeyStep, /exit 1/);

  for (const stepName of [
    'Generate commitperclip token',
    'Run quality gates',
    'Run security gates',
  ]) {
    const step = workflow.match(new RegExp(`- name: ${stepName}[\\s\\S]*?(?=\\n\\s*- name:|\\n\\s*jobs:|\\n?$)`))?.[0];
    assert.ok(step, `${stepName} step should exist`);
    assert.match(step, /if:\s*steps\.commitperclip-key\.outputs\.available == 'true'/);
  }

  const tokenStep = workflow.match(
    /- name: Generate commitperclip token[\s\S]*?(?=\n\s*- name:|\n\s*jobs:|\n?$)/
  )?.[0];
  assert.match(tokenStep, /COMMITPERCLIP_APP_ID:\s*\$\{\{\s*vars\.COMMITPERCLIP_APP_ID\s*\}\}/);

  const failStep = workflow.match(
    /- name: Fail if quality gates failed[\s\S]*?(?=\n\s*- name:|\n\s*jobs:|\n?$)/
  )?.[0];
  assert.ok(failStep, 'quality failure step should exist');
  const failIf = failStep.match(/if:\s*([\s\S]*?)\n\s*run:/)?.[1];
  assert.ok(failIf, 'quality failure step should have an if: guard');
  assert.match(failIf, /steps\.commitperclip-key\.outputs\.available == 'true'/);
  assert.match(failIf, /steps\.quality\.outcome == 'failure'/);
});
