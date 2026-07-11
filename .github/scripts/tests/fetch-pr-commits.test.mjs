import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchPullRequestCommits } from '../fetch-pr-commits.mjs';

test('fetchPullRequestCommits: returns a single short page', async () => {
  const seenPaths = [];
  const commits = await fetchPullRequestCommits(async path => {
    seenPaths.push(path);
    return [{ sha: 'abc123' }];
  }, 'paperclipai/paperclip', 6469, 'token');

  assert.deepEqual(seenPaths, [
    '/repos/paperclipai/paperclip/pulls/6469/commits?per_page=100&page=1',
  ]);
  assert.deepEqual(commits, [{ sha: 'abc123' }]);
});

test('fetchPullRequestCommits: paginates with a stable page size', async () => {
  const seenPaths = [];
  const commits = await fetchPullRequestCommits(async path => {
    seenPaths.push(path);
    const page = Number(new URL(`https://github.com${path}`).searchParams.get('page'));
    const count = page < 3 ? 100 : 50;
    return Array.from({ length: count }, (_, index) => ({
      sha: `${page}-${index + 1}`,
    }));
  }, 'paperclipai/paperclip', 6469, 'token');

  assert.deepEqual(seenPaths, [
    '/repos/paperclipai/paperclip/pulls/6469/commits?per_page=100&page=1',
    '/repos/paperclipai/paperclip/pulls/6469/commits?per_page=100&page=2',
    '/repos/paperclipai/paperclip/pulls/6469/commits?per_page=100&page=3',
  ]);
  assert.equal(commits.length, 250);
  assert.equal(commits.at(-1)?.sha, '3-50');
});

test('fetchPullRequestCommits: never returns more than the GitHub endpoint cap', async () => {
  const commits = await fetchPullRequestCommits(async () => (
    Array.from({ length: 100 }, (_, index) => ({ sha: `${index}` }))
  ), 'paperclipai/paperclip', 6469, 'token');

  assert.equal(commits.length, 250);
});
