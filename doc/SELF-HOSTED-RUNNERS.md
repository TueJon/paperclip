# Self-hosted GitHub Actions runners

The `TueJon/paperclip` fork runs all GitHub Actions jobs on dedicated local
runners. Workflow jobs must use:

```yaml
runs-on: [self-hosted, Linux, X64, paperclip]
```

The `paperclip` label prevents Paperclip jobs from sharing the Wameling or Alt
Text runner pools.

## Current runner pool

Four system services run on `vd-fw` as user `vd`:

- `vd-fw-paperclip-1`
- `vd-fw-paperclip-2`
- `vd-fw-paperclip-3`
- `vd-fw-paperclip-4`

Their installations live at `/home/vd/actions-runner-paperclip-{1..4}`. Check
the pool in GitHub under **Settings → Actions → Runners**, or locally with:

```sh
systemctl status 'actions.runner.TueJon-paperclip.vd-fw-paperclip-*.service'
```

Restart one runner with:

```sh
sudo systemctl restart actions.runner.TueJon-paperclip.vd-fw-paperclip-1.service
```

The repository is private. Do not make it public while persistent self-hosted
runners execute pull-request code; public fork contributions would require an
ephemeral, isolated runner boundary first.

The workflow regression test in
`scripts/__tests__/release-verify-workflow.test.mjs` rejects any job that is not
bound to the dedicated Paperclip runner label.
