import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";

type DbReader = Pick<Db, "select">;

export type ResolveOwnedRunIdInput = {
  runId: string | null | undefined;
  companyId: string;
  actorType: "user" | "agent" | "system";
  agentId?: string | null;
};

/**
 * Resolve untrusted actor run metadata to a persisted heartbeat run.
 *
 * Several attribution columns are uuid FKs to heartbeat_runs.id. Bridge tokens
 * and internal callers can carry synthetic, pruned, stale, or cross-company run
 * ids, so persisting actor.runId directly can abort the originating mutation.
 * Keep valid attribution, but degrade invalid provenance to null.
 */
export async function resolveOwnedRunId(
  dbOrTx: DbReader,
  input: ResolveOwnedRunIdInput,
): Promise<string | null> {
  if (!input.runId || !isUuidLike(input.runId)) return null;
  if (input.actorType !== "agent") return null;

  const run = await dbOrTx
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
    })
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, input.runId))
    .then((rows) => rows[0] ?? null);

  if (!run || run.companyId !== input.companyId) return null;
  if (input.agentId && run.agentId !== input.agentId) return null;
  return run.id;
}
