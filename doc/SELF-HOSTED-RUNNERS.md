# Self-hosted GitHub Actions runners

The `TueJon/paperclip` fork runs all GitHub Actions jobs on dedicated local
runners split into two pools.

Normal CI jobs use `[self-hosted, Linux, X64, paperclip-ci]`. Docker and release
smoke jobs use `[self-hosted, Linux, X64, paperclip-docker]`. These labels keep
Paperclip jobs off the Wameling and Alt Text runner pools, and keep PR code away
from the Docker socket.

## Current runner pool

Four sandboxed CI services run on `vd-fw` as separate unprivileged users:

- `vd-fw-paperclip-sandbox-1`
- `vd-fw-paperclip-sandbox-2`
- `vd-fw-paperclip-sandbox-3`
- `vd-fw-paperclip-sandbox-4`

Their installations live under `/var/lib/paperclip-runner-{1..4}`. Each service
has `ProtectHome=true`, `ProtectSystem=strict`, `PrivateTmp=true`,
`NoNewPrivileges=true`, a private Unix identity, and no Docker or sudo group.
Check the pool in GitHub under **Settings → Actions → Runners**, or locally with:

```sh
systemctl status 'actions.runner.TueJon-paperclip.vd-fw-paperclip-sandbox-*.service'
```

Restart one runner with:

```sh
sudo systemctl restart actions.runner.TueJon-paperclip.vd-fw-paperclip-sandbox-1.service
```

The `paperclip-docker` label is restricted to `vd-fw-paperclip-1`, the trusted
local runner used by push/dispatch-only Docker workflows. Never add that label
to a PR job.

The repository is private. Do not make it public while persistent self-hosted
runners execute pull-request code; public fork contributions would require an
ephemeral, isolated runner boundary first.

The workflow regression test in
`scripts/__tests__/release-verify-workflow.test.mjs` checks every job, rejects
non-local reusable workflows, enforces the correct CI/Docker pool, and prevents
shared pnpm-store caching. Browser jobs upload their Playwright evidence and
then remove generated `playwright-report` and `test-results` directories with
an `always()` cleanup step so a reusable runner worktree retains no test state.
