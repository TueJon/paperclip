import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkLockfile } from '../check-pr-lockfile.mjs';

const makeFiles = (filenames) => filenames.map(f => ({ filename: f, status: 'modified' }));

test('passes when lockfile is not changed', () => {
  assert.equal(checkLockfile(makeFiles(['src/foo.ts']), 'someuser', 'fix/bug').passed, true);
});

test('passes when lockfile changed by refresh bot on correct branch', () => {
  const result = checkLockfile(
    makeFiles(['pnpm-lock.yaml']),
    'github-actions[bot]',
    'chore/refresh-lockfile'
  );
  assert.equal(result.passed, true);
});

test('fails when lockfile changed by regular user', () => {
  const result = checkLockfile(makeFiles(['pnpm-lock.yaml']), 'someuser', 'fix/bug');
  assert.equal(result.passed, false);
  assert.ok(result.failures[0].includes('pnpm-lock.yaml'));
});

test('passes when lockfile changed on a manual-sync branch (inherited upstream refresh)', () => {
  const result = checkLockfile(
    makeFiles(['pnpm-lock.yaml']),
    'tue-Jonas',
    'manual-sync/TWX-1750-upstream-2026-07-13'
  );
  assert.deepEqual(result, { passed: true, failures: [] });
});

test('fails on branches that merely mention manual-sync without the prefix', () => {
  assert.equal(
    checkLockfile(makeFiles(['pnpm-lock.yaml']), 'tue-Jonas', 'feat/manual-sync/foo').passed,
    false
  );
  assert.equal(
    checkLockfile(makeFiles(['pnpm-lock.yaml']), 'tue-Jonas', 'manual-sync').passed,
    false
  );
});

test('fails when lockfile changed by bot on wrong branch', () => {
  const result = checkLockfile(
    makeFiles(['pnpm-lock.yaml']),
    'github-actions[bot]',
    'fix/something-else'
  );
  assert.equal(result.passed, false);
});
