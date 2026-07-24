import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ANCESTOR_LOOKUP_CONCURRENCY,
  checkAiAttribution,
  createUpstreamAncestorChecker,
  findAiAttributionTrailers,
  isManualSyncBranch,
} from '../check-pr-ai-attribution.mjs';

function commit(sha, message) {
  return { sha, commit: { message } };
}

test('blocks the known Paperclip co-author trailer', async () => {
  const result = await checkAiAttribution([
    commit('111111111111', 'fix: example\n\nCo-Authored-By: Paperclip <noreply@paperclip.ing>'),
  ]);

  assert.equal(result.passed, false);
  assert.match(result.failures[0], /111111111111/);
  assert.match(result.failures[0], /Paperclip/);
});

test('blocks Claude and Codex provider trailers case-insensitively', async () => {
  const commits = [
    commit('aaaaaaaaaaaa', 'feat: example\n\nco-authored-by: Claude <noreply@anthropic.com>'),
    commit('bbbbbbbbbbbb', 'fix: example\n\nCo-Authored-By: OpenAI Codex <noreply@openai.com>'),
  ];
  const result = await checkAiAttribution(commits);

  assert.equal(result.passed, false);
  assert.match(result.failures[0], /2 commits/);
  assert.match(result.failures[0], /Claude\/Anthropic/);
  assert.match(result.failures[0], /Codex\/OpenAI/);
});

test('blocks Claude with its AI domain while allowing a human named Claude', async () => {
  const aiResult = await checkAiAttribution([
    commit('abababababab', 'fix: example\n\nCo-Authored-By: Claude <noreply@claude.ai>'),
  ]);
  const humanResult = await checkAiAttribution([
    commit('cdcdcdcdcdcd', 'fix: example\n\nCo-Authored-By: Claude Dupont <claude@example.com>'),
  ]);

  assert.equal(aiResult.passed, false);
  assert.equal(humanResult.passed, true);
});

test('blocks Generated-By, Assisted-By, and generated-with AI footers', async () => {
  const messages = [
    'fix: one\n\nGenerated-By: ChatGPT',
    'fix: two\n\nAI-Assisted-By: GitHub Copilot agent',
    'fix: three\n\n🤖 Generated with Claude Code',
  ];

  for (const [index, message] of messages.entries()) {
    const result = await checkAiAttribution([commit(`${index}`.repeat(12), message)]);
    assert.equal(result.passed, false, message);
  }
});

test('allows legitimate human Co-Authored-By trailers', async () => {
  const result = await checkAiAttribution([
    commit('cccccccccccc', 'feat: collaboration\n\nCo-Authored-By: Claude Dupont <claude@example.com>'),
    commit('dddddddddddd', 'feat: collaboration\n\nCo-Authored-By: Ada Lovelace <ada@example.com>'),
  ]);

  assert.deepEqual(result, { passed: true, failures: [] });
});

test('does not flag prose that merely discusses an AI trailer', async () => {
  const result = await checkAiAttribution([
    commit(
      'eeeeeeeeeeee',
      'test: reject Co-Authored-By: Paperclip trailers\n\nThe test covers generated attribution.'
    ),
  ]);

  assert.equal(result.passed, true);
});

test('fails closed when GitHub did not return every PR commit', async () => {
  const commits = Array.from({ length: 250 }, (_, index) => (
    commit(`${index}`.padStart(12, '0'), `fix: commit ${index}`)
  ));
  const result = await checkAiAttribution(commits, 251);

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

test('isManualSyncBranch matches only the manual-sync/ prefix', () => {
  assert.equal(isManualSyncBranch('manual-sync/TWX-1750-upstream-2026-07-13'), true);
  assert.equal(isManualSyncBranch('manual-sync'), false);
  assert.equal(isManualSyncBranch('feat/manual-sync/foo'), false);
  assert.equal(isManualSyncBranch(undefined), false);
});

test('manual-sync: exempts trailers only on verified upstream-ancestor commits', async () => {
  const upstreamShas = new Set(['aaaaaaaaaaaa']);
  const checked = [];
  const result = await checkAiAttribution(
    [
      commit('aaaaaaaaaaaa', 'feat: upstream work\n\nCo-Authored-By: Claude <noreply@anthropic.com>'),
      commit('ffffffffffff', 'fix: resolve sync conflicts\n\nCo-Authored-By: Claude <noreply@anthropic.com>'),
    ],
    2,
    {
      branch: 'manual-sync/TWX-1750-upstream-2026-07-13',
      isUpstreamAncestor: async sha => {
        checked.push(sha);
        return upstreamShas.has(sha);
      },
    }
  );

  // Only violating commits are looked up; the inherited upstream commit is
  // exempt while the sync-branch commit stays flagged.
  assert.deepEqual([...checked].sort(), ['aaaaaaaaaaaa', 'ffffffffffff']);
  assert.equal(result.passed, false);
  assert.match(result.failures[0], /1 commit\b/);
  assert.match(result.failures[0], /ffffffffffff/);
  assert.doesNotMatch(result.failures[0], /aaaaaaaaaaaa/);
});

test('manual-sync: passes when every violating commit is inherited from upstream', async () => {
  const result = await checkAiAttribution(
    [
      commit('aaaaaaaaaaaa', 'feat: upstream one\n\nCo-Authored-By: Claude <noreply@anthropic.com>'),
      commit('bbbbbbbbbbbb', 'feat: upstream two\n\n🤖 Generated with Claude Code'),
      commit('cccccccccccc', 'Merge upstream/master into manual-sync/TWX-1750'),
    ],
    3,
    {
      branch: 'manual-sync/TWX-1750-upstream-2026-07-13',
      isUpstreamAncestor: async () => true,
    }
  );

  assert.deepEqual(result, { passed: true, failures: [] });
});

test('manual-sync: fails closed when no ancestry checker is available', async () => {
  const result = await checkAiAttribution(
    [commit('aaaaaaaaaaaa', 'feat: upstream\n\nCo-Authored-By: Claude <noreply@anthropic.com>')],
    1,
    { branch: 'manual-sync/TWX-1750-upstream-2026-07-13' }
  );

  assert.equal(result.passed, false);
});

test('ordinary branches get no exemption even with an ancestry checker', async () => {
  const result = await checkAiAttribution(
    [commit('aaaaaaaaaaaa', 'feat: example\n\nCo-Authored-By: Claude <noreply@anthropic.com>')],
    1,
    { branch: 'feat/some-feature', isUpstreamAncestor: async () => true }
  );

  assert.equal(result.passed, false);
});

test('createUpstreamAncestorChecker accepts only upstream-master ancestors', async () => {
  const seenPaths = [];
  const checker = createUpstreamAncestorChecker(async path => {
    seenPaths.push(path);
    if (path.includes('...aaaaaaaaaaaa')) return { status: 'behind' };
    if (path.includes('...bbbbbbbbbbbb')) return { status: 'diverged' };
    throw new Error('GitHub API GET → 404');
  }, 'token');

  assert.equal(await checker('aaaaaaaaaaaa'), true);
  assert.equal(await checker('bbbbbbbbbbbb'), false);
  assert.equal(await checker('404040404040'), false, 'API errors fail closed');
  assert.equal(await checker('not-a-sha!'), false, 'invalid SHAs are never looked up');
  assert.deepEqual(seenPaths, [
    '/repos/paperclipai/paperclip/compare/master...aaaaaaaaaaaa?per_page=1',
    '/repos/paperclipai/paperclip/compare/master...bbbbbbbbbbbb?per_page=1',
    '/repos/paperclipai/paperclip/compare/master...404040404040?per_page=1',
  ]);
});

test('manual-sync: a checker that rejects for some commits keeps those flagged (fail closed)', async () => {
  const result = await checkAiAttribution(
    [
      commit('aaaaaaaaaaaa', 'feat: upstream one\n\nCo-Authored-By: Claude <noreply@anthropic.com>'),
      commit('bbbbbbbbbbbb', 'feat: upstream two\n\nCo-Authored-By: Claude <noreply@anthropic.com>'),
      commit('cccccccccccc', 'feat: upstream three\n\nCo-Authored-By: Claude <noreply@anthropic.com>'),
    ],
    3,
    {
      branch: 'manual-sync/TWX-1750-upstream-2026-07-13',
      isUpstreamAncestor: async sha => {
        if (sha === 'bbbbbbbbbbbb') throw new Error('GitHub API GET → 403 secondary rate limit');
        return true;
      },
    }
  );

  // The rejected lookup must not take down the whole check (Promise.all
  // semantics) nor exempt the commit — it alone stays flagged.
  assert.equal(result.passed, false);
  assert.match(result.failures[0], /1 commit\b/);
  assert.match(result.failures[0], /bbbbbbbbbbbb/);
  assert.doesNotMatch(result.failures[0], /aaaaaaaaaaaa/);
  assert.doesNotMatch(result.failures[0], /cccccccccccc/);
});

test('manual-sync: ancestor lookups are bounded to the concurrency pool', async () => {
  const commits = Array.from({ length: 40 }, (_, index) =>
    commit(
      `${index}`.padStart(12, 'f'),
      `feat: upstream ${index}\n\nCo-Authored-By: Claude <noreply@anthropic.com>`
    )
  );
  let inFlight = 0;
  let maxInFlight = 0;
  const result = await checkAiAttribution(commits, commits.length, {
    branch: 'manual-sync/TWX-1750-upstream-2026-07-13',
    isUpstreamAncestor: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setImmediate(resolve));
      inFlight -= 1;
      return true;
    },
  });

  assert.equal(result.passed, true);
  assert.ok(
    maxInFlight <= ANCESTOR_LOOKUP_CONCURRENCY,
    `expected at most ${ANCESTOR_LOOKUP_CONCURRENCY} concurrent lookups, saw ${maxInFlight}`
  );
});
