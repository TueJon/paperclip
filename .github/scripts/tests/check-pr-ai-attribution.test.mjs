import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkAiAttribution,
  findAiAttributionTrailers,
} from '../check-pr-ai-attribution.mjs';

function commit(sha, message) {
  return { sha, commit: { message } };
}

test('blocks the known Paperclip co-author trailer', () => {
  const result = checkAiAttribution([
    commit('111111111111', 'fix: example\n\nCo-Authored-By: Paperclip <noreply@paperclip.ing>'),
  ]);

  assert.equal(result.passed, false);
  assert.match(result.failures[0], /111111111111/);
  assert.match(result.failures[0], /Paperclip/);
});

test('blocks Claude and Codex provider trailers case-insensitively', () => {
  const commits = [
    commit('aaaaaaaaaaaa', 'feat: example\n\nco-authored-by: Claude <noreply@anthropic.com>'),
    commit('bbbbbbbbbbbb', 'fix: example\n\nCo-Authored-By: OpenAI Codex <noreply@openai.com>'),
  ];
  const result = checkAiAttribution(commits);

  assert.equal(result.passed, false);
  assert.match(result.failures[0], /2 commits/);
  assert.match(result.failures[0], /Claude\/Anthropic/);
  assert.match(result.failures[0], /Codex\/OpenAI/);
});

test('blocks Claude with its AI domain while allowing a human named Claude', () => {
  const aiResult = checkAiAttribution([
    commit('abababababab', 'fix: example\n\nCo-Authored-By: Claude <noreply@claude.ai>'),
  ]);
  const humanResult = checkAiAttribution([
    commit('cdcdcdcdcdcd', 'fix: example\n\nCo-Authored-By: Claude Dupont <claude@example.com>'),
  ]);

  assert.equal(aiResult.passed, false);
  assert.equal(humanResult.passed, true);
});

test('blocks Generated-By, Assisted-By, and generated-with AI footers', () => {
  const messages = [
    'fix: one\n\nGenerated-By: ChatGPT',
    'fix: two\n\nAI-Assisted-By: GitHub Copilot agent',
    'fix: three\n\n🤖 Generated with Claude Code',
  ];

  for (const [index, message] of messages.entries()) {
    assert.equal(
      checkAiAttribution([commit(`${index}`.repeat(12), message)]).passed,
      false,
      message
    );
  }
});

test('allows legitimate human Co-Authored-By trailers', () => {
  const result = checkAiAttribution([
    commit('cccccccccccc', 'feat: collaboration\n\nCo-Authored-By: Claude Dupont <claude@example.com>'),
    commit('dddddddddddd', 'feat: collaboration\n\nCo-Authored-By: Ada Lovelace <ada@example.com>'),
  ]);

  assert.deepEqual(result, { passed: true, failures: [] });
});

test('does not flag prose that merely discusses an AI trailer', () => {
  const result = checkAiAttribution([
    commit(
      'eeeeeeeeeeee',
      'test: reject Co-Authored-By: Paperclip trailers\n\nThe test covers generated attribution.'
    ),
  ]);

  assert.equal(result.passed, true);
});

test('fails closed when GitHub did not return every PR commit', () => {
  const commits = Array.from({ length: 250 }, (_, index) => (
    commit(`${index}`.padStart(12, '0'), `fix: commit ${index}`)
  ));
  const result = checkAiAttribution(commits, 251);

  assert.equal(result.passed, false);
  assert.match(result.failures[0], /only 250 of 251/);
  assert.match(result.failures[0], /split or rebase/);
});

test('returns structured trailer matches without exposing unrelated lines', () => {
  const matches = findAiAttributionTrailers(
    'fix: example\n\nGenerated-By: Paperclip Agent\nSigned-off-by: Jonas <mail@example.com>'
  );

  assert.deepEqual(matches, [{ trailer: 'generated-by', identity: 'Paperclip' }]);
});
