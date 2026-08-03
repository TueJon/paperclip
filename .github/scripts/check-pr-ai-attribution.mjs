#!/usr/bin/env node
/**
 * check-pr-ai-attribution.mjs
 * Rejects AI-attribution footers in PR commit messages while preserving
 * legitimate human Co-Authored-By trailers.
 *
 * Manual-sync exception: `manual-sync/*` PRs merge upstream/master wholesale,
 * so they inherit upstream commits whose messages may carry AI-attribution
 * trailers written by upstream contributors. Those trailers are upstream
 * history, not new attribution added in this repo, and rewriting them would
 * destroy the shared merge ancestry the sync exists to preserve. On a
 * manual-sync branch a violating commit is therefore exempt if — and only
 * if — it is verified to be an ancestor of upstream master via the GitHub
 * compare API. Commits authored on the sync branch itself (merge commits,
 * conflict resolutions) can never be upstream ancestors and stay fully
 * checked, as does every non-manual-sync branch. Verification failures
 * (API error, unknown SHA) fail closed: the commit stays flagged.
 *
 * Export: checkAiAttribution(commits, expectedCommitCount, options) →
 *   { passed: boolean, failures: string[] }
 */
import { fileURLToPath } from 'node:url';

export const UPSTREAM_REPO = 'paperclipai/paperclip';
// Default branch of UPSTREAM_REPO. If upstream ever renames master→main the
// compare API would 404 for every commit and the exemption would silently
// fail closed on each sync — update this constant alongside that rename.
export const UPSTREAM_DEFAULT_BRANCH = 'master';
// A weekly upstream sync can carry 100+ trailer-bearing commits; firing one
// compare request per commit all at once risks GitHub secondary rate limits
// (which fail closed and collapse the exemption), so lookups run in a small
// pool instead.
export const ANCESTOR_LOOKUP_CONCURRENCY = 5;

export function isManualSyncBranch(branch) {
  return typeof branch === 'string' && branch.startsWith('manual-sync/');
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Returns an async (sha) => boolean that reports whether the commit is an
 * ancestor of upstream master. Fails closed (false) on any API error.
 */
export function createUpstreamAncestorChecker(fetchFromGitHub, token, upstreamRepo = UPSTREAM_REPO) {
  return async sha => {
    if (!/^[0-9a-f]{7,40}$/i.test(sha ?? '')) return false;
    try {
      // per_page=1: only `status` is read, so skip the commit-list payload.
      const comparison = await fetchFromGitHub(
        `/repos/${upstreamRepo}/compare/${UPSTREAM_DEFAULT_BRANCH}...${sha}?per_page=1`,
        token
      );
      // "identical"/"behind" ⇒ sha is reachable from upstream master, i.e.
      // genuine inherited upstream history. "ahead"/"diverged" ⇒ authored
      // outside upstream master — not exempt.
      return comparison?.status === 'identical' || comparison?.status === 'behind';
    } catch {
      return false;
    }
  };
}

const TRAILER_RE =
  /^\s*(co-?authored-by|generated-by|assisted-by|ai-generated-by|ai-assisted-by)\s*:\s*(.+?)\s*$/gim;
const GENERATED_WITH_RE = /^\s*(?:🤖\s*)?(generated|assisted)\s+(?:with|by)\s+(.+?)\s*$/gim;

const AI_IDENTITIES = [
  { label: 'Paperclip', pattern: /\bpaperclip\b|@paperclip\.(?:ing|local)\b/i },
  {
    label: 'Claude/Anthropic',
    pattern: /\banthropic\b|@(?:anthropic\.com|claude\.ai)\b|\bclaude\s+(?:code|ai|bot|agent)\b/i,
  },
  { label: 'Codex/OpenAI', pattern: /\bcodex\b|\bopenai\b|@openai\.com\b|\bchatgpt\b/i },
  { label: 'GitHub Copilot', pattern: /\bgithub\s+copilot\b|\bcopilot\s+(?:bot|agent)\b/i },
  {
    label: 'Gemini',
    pattern: /\bgoogle\s+gemini\b|\bgemini\s+(?:ai|bot|agent)\b|\bgemini\b[^<]*<[^>]*@google\.com>/i,
  },
  { label: 'Cursor', pattern: /\bcursor\s+(?:ai|bot|agent)\b|@cursor\.com\b/i },
  { label: 'Devin', pattern: /\bdevin\s+(?:ai|bot|agent)\b/i },
  { label: 'Jules', pattern: /\bjules\s+(?:ai|bot|agent)\b/i },
  { label: 'Grok', pattern: /\bgrok\s+(?:ai|bot|agent)\b/i },
  { label: 'Generic AI agent', pattern: /\b(?:ai|llm)(?:\s+coding)?\s+(?:assistant|bot|agent)\b/i },
];

function identifyAi(value) {
  return AI_IDENTITIES.find(({ pattern }) => pattern.test(value))?.label ?? null;
}

export function findAiAttributionTrailers(message) {
  const matches = [];

  for (const pattern of [TRAILER_RE, GENERATED_WITH_RE]) {
    pattern.lastIndex = 0;
    for (const match of message.matchAll(pattern)) {
      const identity = identifyAi(match[2]);
      if (identity) {
        matches.push({ trailer: match[1].toLowerCase(), identity });
      }
    }
  }

  return matches;
}

export async function checkAiAttribution(commits, expectedCommitCount = commits.length, options = {}) {
  const { branch, isUpstreamAncestor } = options;

  const truncated = Number.isInteger(expectedCommitCount) && expectedCommitCount > commits.length;
  if (truncated && !isManualSyncBranch(branch)) {
    return {
      passed: false,
      failures: [
        `Could inspect only ${commits.length} of ${expectedCommitCount} PR commits for AI attribution. ` +
        'GitHub caps the pull-request commit endpoint at 250 commits; split or rebase the PR so every commit can be checked.',
      ],
    };
  }
  // A manual-sync branch merges upstream wholesale, so exceeding the 250-commit
  // API cap is expected and cannot be fixed by splitting or rebasing without
  // discarding upstream's authored history. The commits beyond the cap are
  // upstream ancestors by construction — exactly what the exemption below
  // already forgives — so report the truncation instead of failing on it. The
  // 250 commits the API does return are still checked in full.
  const truncationNotes = truncated
    ? [
      `Inspected ${commits.length} of ${expectedCommitCount} PR commits for AI attribution ` +
      '(GitHub caps the pull-request commit endpoint at 250). Allowed because this is a ' +
      'manual-sync branch, where the commits beyond the cap are inherited upstream history.',
    ]
    : [];

  let violations = commits.flatMap(commit => {
    const trailers = findAiAttributionTrailers(commit.commit?.message ?? '');
    if (trailers.length === 0) return [];
    return [{ sha: commit.sha ?? '', identities: [...new Set(trailers.map(item => item.identity))] }];
  });

  if (violations.length > 0 && isManualSyncBranch(branch) && typeof isUpstreamAncestor === 'function') {
    const inherited = await mapWithConcurrency(
      violations,
      ANCESTOR_LOOKUP_CONCURRENCY,
      async violation => {
        try {
          return await isUpstreamAncestor(violation.sha);
        } catch {
          return false; // unverifiable commits stay flagged (fail closed)
        }
      }
    );
    violations = violations.filter((_, index) => !inherited[index]);
  }

  if (violations.length === 0) {
    return truncationNotes.length > 0
      ? { passed: true, failures: [], informational: truncationNotes }
      : { passed: true, failures: [] };
  }

  const sample = violations
    .slice(0, 5)
    .map(({ sha, identities }) => `\`${sha.slice(0, 12) || 'unknown'}\` (${identities.join(', ')})`)
    .join(', ');
  const remainder = violations.length > 5 ? `, and ${violations.length - 5} more` : '';

  return {
    passed: false,
    ...(truncationNotes.length > 0 ? { informational: truncationNotes } : {}),
    failures: [
      `AI-attribution trailer detected in ${violations.length} commit${violations.length === 1 ? '' : 's'}: ` +
      `${sample}${remainder}. Remove the AI Co-Authored-By/Generated-By/Assisted-By footer and rewrite the affected commit message. ` +
      'Human Co-Authored-By trailers remain allowed.',
    ],
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const commits = JSON.parse(process.env.PR_COMMITS ?? '[]');
  const expected = Number.parseInt(process.env.PR_COMMIT_COUNT ?? `${commits.length}`, 10);
  // Standalone mode has no GitHub token, so no upstream-ancestry exemption:
  // manual-sync branches fail closed here just like every other branch.
  const result = await checkAiAttribution(commits, expected);
  console.log(JSON.stringify(result));
  process.exit(result.passed ? 0 : 1);
}
