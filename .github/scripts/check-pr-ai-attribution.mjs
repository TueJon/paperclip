#!/usr/bin/env node
/**
 * check-pr-ai-attribution.mjs
 * Rejects AI-attribution footers in PR commit messages while preserving
 * legitimate human Co-Authored-By trailers.
 *
 * Export: checkAiAttribution(commits, expectedCommitCount) →
 *   { passed: boolean, failures: string[] }
 */
import { fileURLToPath } from 'node:url';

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

export function checkAiAttribution(commits, expectedCommitCount = commits.length) {
  if (Number.isInteger(expectedCommitCount) && expectedCommitCount > commits.length) {
    return {
      passed: false,
      failures: [
        `Could inspect only ${commits.length} of ${expectedCommitCount} PR commits for AI attribution. ` +
        'GitHub caps the pull-request commit endpoint at 250 commits; split or rebase the PR so every commit can be checked.',
      ],
    };
  }

  const violations = commits.flatMap(commit => {
    const trailers = findAiAttributionTrailers(commit.commit?.message ?? '');
    if (trailers.length === 0) return [];
    return [{ sha: commit.sha ?? '', identities: [...new Set(trailers.map(item => item.identity))] }];
  });

  if (violations.length === 0) {
    return { passed: true, failures: [] };
  }

  const sample = violations
    .slice(0, 5)
    .map(({ sha, identities }) => `\`${sha.slice(0, 12) || 'unknown'}\` (${identities.join(', ')})`)
    .join(', ');
  const remainder = violations.length > 5 ? `, and ${violations.length - 5} more` : '';

  return {
    passed: false,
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
  const result = checkAiAttribution(commits, expected);
  console.log(JSON.stringify(result));
  process.exit(result.passed ? 0 : 1);
}
