/**
 * Shared detection for the `issues_open_routine_execution_uq` partial unique
 * index, which allows at most one *open* routine-execution issue per
 * (company, origin kind/id, dispatch fingerprint) while it holds an execution
 * lock (`execution_run_id is not null`).
 *
 * Postgres surfaces the violation as a 23505 with that constraint name, but the
 * driver frequently wraps it (drizzle error -> `cause` chain), so callers must
 * walk the chain instead of inspecting only the top-level error.
 */
export function isOpenRoutineExecutionLockConflict(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current && typeof current === "object" && depth < 5; depth += 1) {
    const candidate = current as { code?: string; constraint?: string; constraint_name?: string };
    const constraint = candidate.constraint ?? candidate.constraint_name;
    if (candidate.code === "23505" && constraint === "issues_open_routine_execution_uq") {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
