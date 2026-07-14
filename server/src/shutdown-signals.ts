export type ShutdownSignal = "SIGTERM" | "SIGINT";

type ShutdownDatabaseDrainOptions<TDrainResult> = {
  signal: ShutdownSignal;
  drainRunningRunsForShutdown?: (signal: ShutdownSignal) => Promise<TDrainResult>;
  onDrainComplete?: (result: TDrainResult) => void;
  onDrainError?: (error: unknown) => void;
  shutdownApplication?: () => void;
  stopEmbeddedPostgres?: () => Promise<void>;
  onEmbeddedPostgresStopError?: (error: unknown) => void;
};

/**
 * Remove foreign SIGTERM/SIGINT listeners so the server's graceful shutdown
 * handler is the only one that decides when the process exits.
 *
 * embedded-postgres registers async-exit-hook at module load; that hook's
 * signal listeners stop the PG clusters and then call process.exit(128+signal)
 * from their own listener, pre-empting the server's graceful shutdown
 * (heartbeat run drain). Under systemd every controlled stop exited with
 * status 143 before the drain could run, and active heartbeat runs were reaped
 * as orphaned on the next startup instead of being reclassified as
 * server_shutdown_interrupted. The server stops embedded Postgres explicitly
 * in its own shutdown path, so foreign signal listeners are removed just
 * before the server registers its handlers.
 *
 * Returns the number of removed listeners so the caller can log the claim.
 */
export function claimShutdownSignals(
  signals: ReadonlyArray<ShutdownSignal> = ["SIGTERM", "SIGINT"],
): number {
  let removed = 0;
  for (const signal of signals) {
    for (const listener of process.listeners(signal)) {
      process.removeListener(signal, listener);
      removed += 1;
    }
  }
  return removed;
}

/**
 * Keep the database alive until heartbeat reconciliation and application
 * teardown have finished. embedded-postgres must be the final participant in
 * this phase: stopping it sooner makes the drain's first query race a closed
 * connection and leaves running rows for startup orphan reaping.
 */
export async function drainBeforeStoppingEmbeddedPostgres<TDrainResult>(
  options: ShutdownDatabaseDrainOptions<TDrainResult>,
): Promise<void> {
  if (options.drainRunningRunsForShutdown) {
    try {
      const result = await options.drainRunningRunsForShutdown(options.signal);
      options.onDrainComplete?.(result);
    } catch (error) {
      options.onDrainError?.(error);
    }
  }

  options.shutdownApplication?.();

  if (options.stopEmbeddedPostgres) {
    try {
      await options.stopEmbeddedPostgres();
    } catch (error) {
      options.onEmbeddedPostgresStopError?.(error);
    }
  }
}
