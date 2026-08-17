# Session rotation policy

Paperclip resumes an agent in the same adapter session across heartbeats, so a long issue
produces one continuation chain. Session rotation is the only mechanism that bounds how much
context such a chain carries. This page describes the policy, its defaults, and how to
override it for one agent.

## What rotation does

When a session outgrows its policy, Paperclip clears the adapter session id and starts a new
session on the next heartbeat. It injects a handoff block into the new session that carries:

- the previous session id,
- the issue id,
- the rotation reason,
- the last run summary,
- the issue continuation summary.

Rotation does not touch issue state, and it does not touch the execution workspace or the
worktree. Those are resolved separately on every run.

## Workspace-busy continuation bound

A run targeting a shared project workspace is stopped before adapter dispatch when another
live run holds that workspace. `finalizeWorkspaceBusyDeferral` in
`server/src/services/heartbeat.ts` cancels that no-op run and
`scheduleBoundedRetryForRun` creates a `workspace_busy_retry` continuation. The scheduled
run deliberately inherits the task key and saved adapter session so the issue and execution
lock are not dropped while the holder remains live.

That inheritance used to have an unbounded context side effect. Backoff capped how often the
lock was polled, but every continuation that eventually reached adapter dispatch still
resumed the same long-lived session. Repeated contention episodes therefore replayed and
grew the old session until the general token ceiling happened to observe a sufficiently
large usage report. A session-compaction override could disable even that ceiling.

Paperclip now treats the first productive run after any workspace-busy deferral as a
mandatory rotation boundary. The retry chain may continue waiting as long as the holder is
live, but when the workspace frees, `evaluateSessionCompaction` starts a fresh adapter
session and injects the normal bounded handoff (last run summary plus up to 1,500 characters
of the issue continuation summary). Issue status, assignee, execution lock, workspace, and
routine cadence are unchanged. This safeguard is independent of per-agent compaction
overrides: disabling ordinary threshold-based rotation does not permit a workspace-busy
retry to replay an unbounded session. Post-run session resolution also treats the previous
session as unavailable. If the fresh attempt returns no new session metadata or fails before
it can create a session, Paperclip clears the saved task session instead of restoring the
retired ID for a later retry. Session resolution and persistence use the effective execution
adapter, so a master-runtime failover clears the exact target-runtime session that was loaded.
That persistence completes before Paperclip releases the issue execution lock and promotes a
queued wake, preventing the next run from observing the retired session during finalization.

## Policy fields

The policy lives in `packages/adapter-utils/src/session-compaction.ts`.

| Field | Meaning | `0` means |
|---|---|---|
| `enabled` | Master switch for rotation on this agent | rotation is off |
| `maxSessionRuns` | Rotate after this many runs on one session | no run limit |
| `maxRawInputTokens` | Rotate when the latest run reports this many raw input tokens | no raw-token limit |
| `maxCachedInputTokens` | Rotate when the latest run reports this many cached input tokens | no cached-token limit |
| `maxSessionAgeHours` | Rotate when the session reaches this age | no age limit |

Thresholds are evaluated in the order listed above, and the first one that trips supplies the
rotation reason recorded on the run. They read different signals:

- `maxSessionRuns` compares against the number of runs recorded on the session, including the
  run that just finished.
- `maxRawInputTokens` and `maxCachedInputTokens` compare against the **latest run's** usage
  totals. A session whose usage the adapter never reported is never rotated on tokens.
- `maxSessionAgeHours` compares against the span between the session's oldest and latest runs.

If `enabled` is false, or every threshold is `0`, the session never rotates.

### Why both token channels are checked

Adapters disagree about where resumed context is billed. Codex reports it as `inputTokens`.
Claude reports it as cache reads. Bounding one channel therefore leaves the other unbounded,
so `maxRawInputTokens` and `maxCachedInputTokens` are both applied.

## Defaults per adapter

An adapter declares its default policy through `AdapterSessionManagement.defaultSessionCompaction`.

**Adapters with `nativeContextManagement: "confirmed"`** — `claude_local`, `codex_local`,
`hermes_local`, `hermes_gateway` — use `ADAPTER_MANAGED_SESSION_POLICY`:

| `enabled` | `maxSessionRuns` | `maxRawInputTokens` | `maxCachedInputTokens` | `maxSessionAgeHours` |
|---|---|---|---|---|
| `true` | `0` (unlimited) | `20,000,000` | `20,000,000` | `0` (unlimited) |

These adapters compact their own conversation, so runs and age stay unlimited: a productive
chain is never rotated for merely being long. The token ceiling is a safety net, because
native compaction bounds a single prompt, not how much input a long-lived session
accumulates. `20M` sits above the 99th percentile of every measured lane.

**Every other sessioned adapter** uses the general default: rotation enabled, `200` runs,
`2,000,000` raw input tokens, `20,000,000` cached input tokens, `72` hours.

An adapter type that is in neither group gets the general thresholds with `enabled` derived
from `LEGACY_SESSIONED_ADAPTER_TYPES`.

> **Adding a natively-compacting adapter:** rotation resolves the policy from the
> `ADAPTER_SESSION_MANAGEMENT` map **by adapter type**, not from the registered adapter
> module. Declaring `sessionManagement` on the module alone is not enough — an adapter that
> is missing from the map falls through to `LEGACY_SESSIONED_ADAPTER_TYPES`, resolves to
> `enabled: false`, and is never rotated however large its sessions grow. Add the adapter to
> both places and keep them in sync.

## Overriding the policy for one agent

Set any subset of the fields under `runtimeConfig.heartbeat.sessionCompaction` on the agent.
Unset fields fall back to the adapter default. Values are coerced: numbers are floored and
clamped at `0`, and booleans accept `true`/`false`, `1`/`0`, `yes`/`no`, `on`/`off`.

```jsonc
{
  "heartbeat": {
    "sessionCompaction": {
      "maxCachedInputTokens": 8000000
    }
  }
}
```

`heartbeat.sessionRotation` and a top-level `sessionCompaction` are accepted as aliases for
the same object.

To disable ordinary threshold-based rotation for one agent, set every threshold to `0`, or
set `"enabled": false`. The workspace-busy continuation bound above still applies.

## External adapter plugins

`AdapterSessionManagement.defaultSessionCompaction` accepts `SessionCompactionPolicyInput`,
in which `maxCachedInputTokens` is optional. A plugin built before that field existed keeps
compiling and resolves to `0` for it, which means the cached channel is opted out rather than
silently given a ceiling. Declare the field to get the bound.
