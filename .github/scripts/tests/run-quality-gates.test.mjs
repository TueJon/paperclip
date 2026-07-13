import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateQualityGates, findExistingComment } from '../run-quality-gates.mjs';

test('findExistingComment: paginates until it finds the commitperclip comment', async () => {
  const seenPaths = [];
  const comment = await findExistingComment(async (path) => {
    seenPaths.push(path);
    if (path.endsWith('page=1')) {
      return Array.from({ length: 100 }, (_, index) => ({
        id: index + 1,
        user: { login: 'someone-else' },
        body: 'unrelated',
      }));
    }
    if (path.endsWith('page=2')) {
      return [{
        id: 200,
        user: { login: 'commitperclip[bot]' },
        body: 'Looks good.\n\n— commitperclip',
      }];
    }
    return [];
  }, 'token', 'paperclipai/paperclip', 6469);

  assert.equal(comment.id, 200);
  assert.deepEqual(seenPaths, [
    '/repos/paperclipai/paperclip/issues/6469/comments?per_page=100&page=1',
    '/repos/paperclipai/paperclip/issues/6469/comments?per_page=100&page=2',
  ]);
});

test('findExistingComment: returns null when no signed comment exists', async () => {
  const comment = await findExistingComment(async () => ([
    {
      id: 1,
      user: { login: 'commitperclip[bot]' },
      body: 'Unsigned status update',
    },
  ]), 'token', 'paperclipai/paperclip', 6469);

  assert.equal(comment, null);
});

test('findExistingComment: recognizes a fork-local commitperclip bot', async () => {
  const comment = await findExistingComment(async () => ([
    {
      id: 4273223,
      user: { login: 'commitperclip-tue-jonas[bot]', type: 'Bot' },
      body: 'Gate failure.\n\n— commitperclip',
    },
  ]), 'token', 'TueJon/paperclip', 82);

  assert.equal(comment.id, 4273223);
});

test('findExistingComment: does not trust a human with a commitperclip-like login', async () => {
  const comment = await findExistingComment(async () => ([
    {
      id: 1,
      user: { login: 'commitperclip-lookalike[bot]', type: 'User' },
      body: 'Spoofed.\n\n— commitperclip',
    },
  ]), 'token', 'TueJon/paperclip', 82);

  assert.equal(comment, null);
});

test('evaluateQualityGates: includes AI-attribution failures from PR commits', async () => {
  const result = await evaluateQualityGates({
    pr: {
      title: 'fix: enforce attribution policy',
      body: '',
      commits: 1,
      base: { ref: 'master' },
    },
    files: [{ filename: '.github/scripts/tests/example.test.mjs', status: 'modified' }],
    commits: [{
      sha: 'deadbeef1234567890',
      commit: {
        message: 'fix: example\n\nCo-Authored-By: Paperclip <noreply@paperclip.ing>',
      },
    }],
    author: 'tue-Jonas',
    branch: 'fix/TWX-10-ai-attribution-gate',
    token: 'token',
    repo: 'TueJon/paperclip',
    prNumber: 99,
    dependencyCheck: async () => ({ passed: true, informational: [] }),
  });

  assert.equal(result.passed, false);
  assert.ok(result.failures.some(failure => failure.includes('AI-attribution trailer')));
  assert.ok(result.failures.some(failure => failure.includes('deadbeef1234')));
});

test('evaluateQualityGates: manual-sync PR keeps inherited lockfile and trailers, flags new ones', async () => {
  const upstreamShas = new Set(['aaaaaaaaaaaa']);
  const result = await evaluateQualityGates({
    pr: {
      title: 'chore: sync upstream master',
      body: '',
      commits: 2,
      base: { ref: 'master' },
    },
    files: [
      { filename: 'pnpm-lock.yaml', status: 'modified' },
      { filename: 'src/example.ts', status: 'modified' },
    ],
    commits: [
      {
        sha: 'aaaaaaaaaaaa',
        commit: { message: 'feat: upstream work\n\nCo-Authored-By: Claude <noreply@anthropic.com>' },
      },
      {
        sha: 'ffffffffffff',
        commit: { message: 'fix: conflict resolution\n\nCo-Authored-By: Claude <noreply@anthropic.com>' },
      },
    ],
    author: 'tue-Jonas',
    branch: 'manual-sync/TWX-1750-upstream-2026-07-13',
    token: 'token',
    repo: 'TueJon/paperclip',
    prNumber: 95,
    dependencyCheck: async () => ({ passed: true, informational: [] }),
    upstreamAncestorCheck: async sha => upstreamShas.has(sha),
  });

  // Inherited upstream lockfile + trailer are exempt on manual-sync branches…
  assert.ok(!result.failures.some(failure => failure.includes('pnpm-lock.yaml')));
  assert.ok(!result.failures.some(failure => failure.includes('aaaaaaaaaaaa')));
  // …but a trailer on a commit authored on the sync branch itself still fails.
  assert.ok(result.failures.some(failure =>
    failure.includes('AI-attribution trailer') && failure.includes('ffffffffffff')
  ));
});
