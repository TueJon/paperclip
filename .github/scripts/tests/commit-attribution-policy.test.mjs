import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const agentInstructionsPath = new URL('../../../AGENTS.md', import.meta.url);
const paperclipSkillPath = new URL('../../../skills/paperclip/SKILL.md', import.meta.url);
const docMaintenanceSkillPath = new URL(
  '../../../.agents/skills/doc-maintenance/SKILL.md',
  import.meta.url
);

async function readCommitPolicies() {
  return Promise.all([
    readFile(agentInstructionsPath, 'utf8'),
    readFile(paperclipSkillPath, 'utf8'),
  ]);
}

test('canonical agent policies forbid AI/tool attribution trailers', async () => {
  const policies = await readCommitPolicies();

  for (const policy of policies) {
    assert.match(policy, /never add[^\n]+Co-Authored-By[^\n]+AI\/tool identity/i);
    assert.match(policy, /human `Co-Authored-By` trailer only when[^\n]+genuinely participated/i);
  }
});

test('canonical agent policies do not mandate the Paperclip co-author trailer', async () => {
  const policies = await readCommitPolicies();

  for (const policy of policies) {
    assert.doesNotMatch(policy, /MUST add EXACTLY[^\n]+Co-Authored-By:\s*Paperclip/i);
  }
});

test('commit-generating skills do not embed the Paperclip co-author trailer', async () => {
  const skills = await Promise.all([
    readFile(paperclipSkillPath, 'utf8'),
    readFile(docMaintenanceSkillPath, 'utf8'),
  ]);

  for (const skill of skills) {
    assert.doesNotMatch(
      skill,
      /Co-Authored-By:\s*Paperclip\s*<noreply@paperclip\.ing>/i
    );
  }
});
