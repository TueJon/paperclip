import { isDeepStrictEqual } from "node:util";

export const ISSUE_LIVENESS_ACTION_PATH_FIELDS = [
  "status",
  "workMode",
  "assigneeAgentId",
  "assigneeUserId",
  "executionPolicy",
  "executionState",
  "monitorNextCheckAt",
  "monitorAttemptCount",
  "monitorScheduledBy",
  "projectId",
  "projectWorkspaceId",
  "executionWorkspaceId",
  "executionWorkspacePreference",
  "executionWorkspaceSettings",
] as const;

type ActionPathRecord = Partial<Record<(typeof ISSUE_LIVENESS_ACTION_PATH_FIELDS)[number], unknown>>;

export function issueActionPathMutationAdvancesLivenessEpoch(
  current: ActionPathRecord,
  patch: ActionPathRecord,
) {
  return ISSUE_LIVENESS_ACTION_PATH_FIELDS.some((field) =>
    patch[field] !== undefined && !isDeepStrictEqual(patch[field], current[field])
  );
}
