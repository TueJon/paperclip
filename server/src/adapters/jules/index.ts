import type { ServerAdapterModule } from "../types.js";
import { execute } from "./execute.js";
import { testEnvironment } from "./test.js";
import { JULES_ADAPTER_TYPE } from "./constants.js";

export const julesAdapter: ServerAdapterModule = {
  type: JULES_ADAPTER_TYPE,
  execute,
  testEnvironment,
  models: [],
  supportsLocalAgentJwt: false,
  supportsInstructionsBundle: false,
  requiresMaterializedRuntimeSkills: false,
  agentConfigurationDoc: `# jules agent configuration

Adapter: jules (JulesCoder)

Purpose:
- Drive Google Jules coding sessions from Paperclip via scripts/jules-bridge.mjs.
- Each Paperclip heartbeat creates a Jules session on an already-connected GitHub
  repo, watches it to a terminal state, and reports the PR/session link back.

Guardrails (enforced by default):
- Plan-approval is ON and NOT auto-approved: an unapproved plan pauses the run and
  surfaces the session link back to Paperclip for a human/board decision.
- Scope is low-risk coding on already-connected GitHub repos only. Do not use for
  production, secrets, credentials, or customer data.

Core fields:
- source (string, required): Jules source name, e.g. sources/github-<org>-<repo>.
  Also accepted via env.JULES_SOURCE.
- bridgePath (string, required): absolute path to jules-bridge.mjs. Also accepted
  via env.JULES_BRIDGE_PATH.
- prompt / promptTemplate (string, optional): coding instruction. Defaults to a
  compact prompt built from the Paperclip task context.
- startingBranch (string, optional): branch to start from. Omit to let the bridge
  use the source's real default branch. Also accepted via env.JULES_STARTING_BRANCH.
- nodeBin (string, optional): node binary. Defaults to "node".
- requirePlanApproval (boolean, optional): defaults to true.
- autoApprove (boolean, optional): defaults to false (keep the guardrail).
- autoPr (boolean, optional): defaults to true.
- timeoutSec (number, optional): bridge watch timeout. Defaults to 1800.
- intervalSec (number, optional): bridge poll interval in seconds.

Secrets:
- env.JULES_API_KEY (required): the Jules API key. Inject via Paperclip secrets
  (board-only) rather than inline text. Also read from process.env.JULES_API_KEY.

Session mapping:
- COMPLETED -> run success; PR/session link in resultJson (pullRequestUrl, sessionUrl).
- AWAITING_PLAN_APPROVAL -> non-zero run needing attention, with the session link.
- FAILED / auth / other -> non-zero run with the bridge error and stderr tail.
`,
};
