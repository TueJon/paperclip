export const JULES_ADAPTER_TYPE = "jules";

// Jules session states (https://jules.google/docs/api/) mapped by the adapter.
export const JULES_TERMINAL_SUCCESS = "COMPLETED";
export const JULES_TERMINAL_FAILURE = "FAILED";
export const JULES_AWAITING_PLAN_APPROVAL = "AWAITING_PLAN_APPROVAL";

// jules-bridge.mjs exit codes (see the script header).
//   0 ok · 1 request/API error · 2 auth/config error · 3 timeout or needs human attention
export const BRIDGE_EXIT_NEEDS_HUMAN = 3;
export const BRIDGE_EXIT_AUTH = 2;

export const DEFAULT_WATCH_TIMEOUT_SEC = 1800;
// Extra wall-clock allowed for the child beyond the bridge's own --timeout so the
// bridge can print its result JSON and exit cleanly before we SIGTERM it.
export const CHILD_TIMEOUT_GRACE_SEC = 60;
