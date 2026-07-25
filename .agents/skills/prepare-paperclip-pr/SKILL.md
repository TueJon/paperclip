---
name: prepare-paperclip-pr
description: Prepare a Paperclip branch for PR with commits, template body, and checks.
---
# Prepare Paperclip PR

The standard Paperclip procedure for turning branch work into a reviewed,
green pull request against `paperclipai/paperclip` master. Apply it once per
PR (if a task splits a branch into several PRs, run the whole procedure for
each one).

## 0. Preconditions — worktree safety

* Do all PR work in a **git worktree** on a dedicated branch. The main
  `~/paperclip` checkout typically runs the live Paperclip server — never
  check out branches there. If you are already on a worktree/branch, verify it
  (`git rev-parse --git-dir`, `git branch --show-current`) and proceed.
* If the main checkout is unexpectedly off `master`, fix that first without
  losing work (usually: move that branch's work into a worktree).
* Confirm which remote/ref you are targeting (normally `master` on the
  `paperclipai/paperclip` repo; the task may name a specific remote such as
  `origin` or `public-gh`).

## 1. Commit everything — lose no work

* Make **logical commits** of all uncommitted changes before anything else.
  Do not stash and forget; do not leave files behind. If commits are missing,
  make them.
* Commit messages must end with exactly:
  `Co-Authored-By: Paperclip <noreply@paperclip.ing>`

## 2. Get changes cleanly on top of master

* Fetch the target remote and rebase (or otherwise replay) your branch on top
  of the target master so the PR has no merge conflicts.
* Re-verify after rebase: build/tests relevant to the change still pass at
  whatever depth the task warrants.

## 3. Guardrails checklist (every PR)

* **Never commit `pnpm-lock.yaml`** — the repo has actions that manage it.
  If it is already in a commit, rewrite/drop that change before pushing.
* **Never change `.github/workflows/*`** unless the underlying commit was
  explicitly about that and the task calls it out.
* **No design screenshots / wireframe images** committed to the repo unless
  they are genuinely part of the work product.
* **Migrations**: numbered incrementally with no conflicts against master. If
  master moved and took your number, renumber on top. Make migrations
  **idempotent** so users who already applied the old number are safe.
* **Greptile file limit** (when Greptile is installed/required for the repo):
  keep each PR under **100 changed files**; if a PR exceeds that, split it into
  two. Where Greptile is not in use, this limit is advisory PR-hygiene only.

## 4. Open the PR

* Follow `CONTRIBUTING.md` (repo root,
  https://github.com/paperclipai/paperclip/blob/master/CONTRIBUTING.md) for
  the PR title, message format, and issue description.
* Push the branch and open the PR with `gh`.
* Record the PR URL immediately — every report must include URLs to every PR.

## 5. Review loops

The Greptile loop is **capability-aware**: run it only when Greptile is
installed for the target repo **or** repository policy requires it. Check with
the same signals `check-pr` §4 uses — a Greptile check-run at the current head,
historical Greptile-authored review/comment evidence on the PR, a
Greptile-required status check on the base branch, or the repo appearing in
`GREPTILE_REQUIRED_REPOS` in
`.agents/skills/pr-gardening/scripts/check-readiness.mjs` (currently
`paperclipai/paperclip`).

* **If Greptile is present or repo-required:** run the **/greploop** company
  skill — trigger Greptile review, address its comments, push, and repeat until
  Greptile gives **5/5 with zero unresolved comments** (max 20 turns), tied to
  the exact current head. Do not stop early while turns remain. RUN GREPTILE
  UNTIL IT GETS TO 5/5 — do not stop until Greptile is 5/5, all tests pass, all
  verification checks pass, and there are no merge conflicts.
* **If Greptile is not installed and not required:** skip greploop. Do **not**
  open a human task to install or authorize Greptile just to satisfy this
  default. Instead rely on the available CI plus an independent Reviewer pass
  (run `/check-pr` and hand off to the Reviewer for a second opinion), and
  record in the PR report that Greptile was unavailable/not-required so review
  evidence rests on CI + Reviewer.
* Then run the **/prcheckloop** company skill and address any verification /
  CI failures you can. Do not stop until all tests pass, all verification checks
  pass, and there are no merge conflicts.

## 6. Report back and hand off

* Comment on the driving task: what you did, the PR URL(s), the worktree path
  (use `~` for home), Greptile score, and check status.
* Create a `pull_request` work product for each opened PR (plus `branch` /
  `commit` work products where the branch or a commit is itself the handoff).
* If the task requires follow-up per PR (e.g. sub-issues per PR), create them
  as the task directs and link them.

## Hard rules

* **YOU DO NOT MERGE THE PR YOURSELF. NEVER MERGE THE PR YOURSELF.**
* Never lose work: no orphaned stashes, no dropped files, no force-pushes
  that discard commits.
* Always post the URLs to every pull request you created.
