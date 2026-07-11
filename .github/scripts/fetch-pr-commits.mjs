#!/usr/bin/env node
/**
 * fetch-pr-commits.mjs
 * Fetches the commit list exposed by GitHub's pull-request commits endpoint.
 * GitHub caps that endpoint at 250 commits; callers must compare the returned
 * length with the PR's `commits` count and fail closed when it is incomplete.
 */

const PAGE_SIZE = 100;
const MAX_PULL_REQUEST_COMMITS = 250;

export async function fetchPullRequestCommits(ghFetchFn, repo, prNumber, token) {
  const commits = [];

  for (let page = 1; commits.length < MAX_PULL_REQUEST_COMMITS; page += 1) {
    const remaining = MAX_PULL_REQUEST_COMMITS - commits.length;
    const batch = await ghFetchFn(
      `/repos/${repo}/pulls/${prNumber}/commits?per_page=${PAGE_SIZE}&page=${page}`,
      token
    );
    commits.push(...batch.slice(0, remaining));

    if (batch.length < PAGE_SIZE) {
      break;
    }
  }

  return commits;
}
