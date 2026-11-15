import { loadConfig } from "../config.ts";
import { StateDb } from "../state/db.ts";

/** Routine CLI upkeep is optional and may never change review exit semantics. */
export async function startDatabaseMaintenance(configPath?: string): Promise<() => void> {
  let state: StateDb | undefined;
  try {
    const config = await loadConfig(configPath);
    if (!config.retention.enabled) return () => {};
    state = await StateDb.open();
    const db = state;
    db.automaticMaintenance(config.retention);
    const timer = setInterval(() => db.automaticMaintenance(config.retention), 60 * 60 * 1000);
    timer.unref();
    return () => {
      clearInterval(timer);
      try {
        db.close();
      } catch {
        /* Optional maintenance must not change review status. */
      }
    };
  } catch {
    try {
      state?.close();
    } catch {
      /* Optional maintenance cleanup. */
    }
    try {
      console.error("warning: database maintenance unavailable; review continues");
    } catch {
      /* Optional warning sink. */
    }
    return () => {};
  }
}

export async function runDatabasePrune(input: {
  configPath?: string | undefined;
  dryRun?: boolean;
  compact?: boolean;
  confirm?: boolean;
  state?: StateDb;
  stdout?: (text: string) => void;
}): Promise<void> {
  if (input.compact && input.dryRun) throw new Error("--compact cannot be combined with --dry-run");
  if (input.compact && !input.confirm)
    throw new Error("--compact requires --confirm; stop all Revu processes first");
  const config = await loadConfig(input.configPath);
  // Preview reads a detached snapshot and never migrates or writes the source DB.
  const state = input.state ?? (input.dryRun ? await StateDb.openReadOnly() : await StateDb.open());
  try {
    if (input.compact) {
      state.compactDatabase(input.confirm === true);
      (input.stdout ?? console.log)("database compacted");
      return;
    }
    const report = state.pruneArtifacts({ policy: config.retention, dryRun: input.dryRun === true });
    const cache_pruned = input.dryRun ? undefined : state.pruneChunkResults();
    (input.stdout ?? console.log)(
      JSON.stringify(
        {
          ...report,
          cache_pruned,
          note: "Payload bytes are logical text bytes, not reclaimed disk bytes. Each apply is bounded; repeat to drain deferred rows. Oversized rows above 16 MiB require operator inspection and remain retained. The first removed response row expires the whole logical artifact; tombstoned_remaining counts inaccessible physical remnants, including protected remnants, awaiting reclamation. Pending workflow dependencies are protected. Events, benchmarks, summaries, costs and durable records are retained. Cache keeps its seven-day TTL; dry-run does not prune cache.",
        },
        null,
        2,
      ),
    );
  } finally {
    if (!input.state) state.close();
  }
}
