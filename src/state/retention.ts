import type { Database } from "bun:sqlite";

export interface RetentionPolicy {
  enabled: boolean;
  days: number;
}
export const DEFAULT_RETENTION: RetentionPolicy = { enabled: true, days: 30 };
const DAY = 86_400_000;
const ROW_BUDGET = 100;
const BYTE_BUDGET = 16 * 1024 * 1024;
// Bound examined rows too: protection, age and byte filters run only after selection.
const SCAN_BUDGET = 200;
const CACHE_SCAN_BUDGET = 100;
const ARTIFACTS = ["run_inputs", "reviewer_outputs"] as const;
type Artifact = (typeof ARTIFACTS)[number];
export class ArtifactsExpiredError extends Error {
  constructor(readonly artifact: Artifact) {
    super(`Saved ${artifact} expired under database retention; run summaries and findings remain available`);
    this.name = "ArtifactsExpiredError";
  }
}

export function createRetentionTables(db: Database): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS artifact_expiry (run_id TEXT NOT NULL REFERENCES runs(id), artifact TEXT NOT NULL CHECK(artifact IN ('run_inputs','reviewer_outputs')), expired_at TEXT NOT NULL, PRIMARY KEY(run_id, artifact)); CREATE TABLE IF NOT EXISTS artifact_maintenance (name TEXT PRIMARY KEY, last_at TEXT NOT NULL)",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS artifact_scan_cursors (name TEXT PRIMARY KEY, last_rowid INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS retention_commands_run_idx ON pr_commands(run_id, repo, pr) WHERE status IN ('pending','claimed') OR (retirement_reason IS NULL AND acked_at IS NULL); CREATE INDEX IF NOT EXISTS retention_commands_pr_idx ON pr_commands(repo, pr) WHERE run_id IS NULL AND status IN ('pending','claimed'); CREATE INDEX IF NOT EXISTS retention_actions_run_idx ON tui_actions(run_id) WHERE phase IN ('prepared','undoing') OR cleanup_pending = 1 OR cleanup_conflict = 1 OR (phase = 'committed' AND apply_synced = 0) OR (phase = 'undone' AND undo_synced = 0)",
  );
}

export function assertArtifactAvailable(db: Database, runId: string, artifact: Artifact): void {
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'artifact_expiry'").get())
    return; // Legacy read-only snapshots predate retention.
  if (db.query("SELECT 1 FROM artifact_expiry WHERE run_id = ? AND artifact = ?").get(runId, artifact))
    throw new ArtifactsExpiredError(artifact);
}

// Commands with an exact run reference protect that run. Before a reference is
// known, only pending/claimed work protects its PR. Historical failed receipts do
// not pin the whole repository. Learning journals protect their exact source run.
const PROTECTED =
  "EXISTS (SELECT 1 FROM pr_commands c WHERE c.run_id = r.id AND c.repo = r.repo AND c.pr = COALESCE(r.pr,0) AND (c.status IN ('pending','claimed') OR (c.retirement_reason IS NULL AND c.acked_at IS NULL))) OR EXISTS (SELECT 1 FROM pr_commands c WHERE c.repo = r.repo AND c.pr = COALESCE(r.pr,0) AND c.run_id IS NULL AND c.status IN ('pending','claimed')) OR EXISTS (SELECT 1 FROM tui_actions a WHERE a.run_id = r.id AND (a.phase IN ('prepared','undoing') OR a.cleanup_pending = 1 OR a.cleanup_conflict = 1 OR (a.phase = 'committed' AND a.apply_synced = 0) OR (a.phase = 'undone' AND a.undo_synced = 0))) OR EXISTS (SELECT 1 FROM feedback_claims f WHERE f.repo = r.repo AND f.pr = COALESCE(r.pr,0)) OR EXISTS (SELECT 1 FROM pr_review_leases l WHERE l.repo = r.repo AND l.pr = COALESCE(r.pr,0))";

export interface RetentionReport {
  status: "pruned" | "dry-run" | "not-due" | "disabled";
  cutoff: string;
  // Automatic counts describe only this pass's windows, never the whole backlog.
  report_scope: "complete" | "sampled";
  scanned_rows?: number;
  eligible: { rows: number; payload_bytes: number };
  protected_runs: number;
  deleted: { rows: number; payload_bytes: number };
  remaining: number;
  oversized: { rows: number; payload_bytes: number };
  deferred_rows: number;
  tombstoned_remaining: { rows: number; payload_bytes: number };
  // Payload bytes are measured SQL BLOB lengths, not reclaimable file bytes.
}

// Select the indexed rowid window BEFORE filtering. Persist progress past
// protected/oversized rows and wrap to revisit newly eligible rows later.
function candidateWindow(db: Database, table: Artifact | "chunk_results", limit: number): number[] {
  const cursor = db.query("SELECT last_rowid FROM artifact_scan_cursors WHERE name = ?").get(table) as {
    last_rowid: number;
  } | null;
  const rows = db
    .query(`SELECT rowid FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`)
    .all(cursor?.last_rowid ?? 0, limit) as { rowid: number }[];
  db.run(
    "INSERT INTO artifact_scan_cursors(name,last_rowid) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET last_rowid = excluded.last_rowid",
    [table, rows.length === limit ? (rows.at(-1)?.rowid ?? 0) : 0],
  );
  return rows.map((row) => row.rowid);
}

function pruneAutomaticArtifacts(db: Database, report: RetentionReport, at: string, old: string): void {
  const protectedRuns = new Set<string>();
  report.scanned_rows = 0;
  for (const table of ARTIFACTS) {
    const column = table === "run_inputs" ? "payload_json" : "text";
    const candidates = candidateWindow(db, table, SCAN_BUDGET);
    report.scanned_rows += candidates.length;
    for (const rowid of candidates) {
      const row = db
        .query(
          `SELECT a.run_id, length(CAST(a.${column} AS BLOB)) AS bytes, (${PROTECTED}) AS protected FROM ${table} a JOIN runs r ON r.id = a.run_id WHERE a.rowid = ? AND ${old}`,
        )
        .get(rowid, report.cutoff, report.cutoff) as {
        run_id: string;
        bytes: number;
        protected: number;
      } | null;
      if (row) {
        if (row.protected) protectedRuns.add(row.run_id);
        else {
          report.eligible.rows++;
          report.eligible.payload_bytes += row.bytes;
          if (row.bytes > BYTE_BUDGET) {
            report.oversized.rows++;
            report.oversized.payload_bytes += row.bytes;
          } else if (
            report.deleted.rows < ROW_BUDGET &&
            row.bytes <= BYTE_BUDGET - report.deleted.payload_bytes
          ) {
            db.run(
              "INSERT INTO artifact_expiry(run_id, artifact, expired_at) VALUES (?,?,?) ON CONFLICT DO NOTHING",
              [row.run_id, table, at],
            );
            db.run(`DELETE FROM ${table} WHERE rowid = ?`, [rowid]);
            report.deleted.rows++;
            report.deleted.payload_bytes += row.bytes;
          }
        }
      }
    }
    // Remnant reporting is sampled too, including newly protected remnants.
    for (const rowid of candidates) {
      const remnant = db
        .query(
          `SELECT length(CAST(a.${column} AS BLOB)) AS bytes FROM ${table} a JOIN artifact_expiry e ON e.run_id = a.run_id AND e.artifact = ? WHERE a.rowid = ?`,
        )
        .get(table, rowid) as { bytes: number } | null;
      if (remnant) {
        report.tombstoned_remaining.rows++;
        report.tombstoned_remaining.payload_bytes += remnant.bytes;
      }
    }
  }
  report.protected_runs = protectedRuns.size;
  report.remaining = report.eligible.rows - report.deleted.rows;
  report.deferred_rows = report.remaining - report.oversized.rows;
  const cacheCutoff = new Date(Date.parse(at) - 7 * DAY).toISOString();
  for (const rowid of candidateWindow(db, "chunk_results", CACHE_SCAN_BUDGET))
    db.run("DELETE FROM chunk_results WHERE rowid = ? AND created_at < ?", [rowid, cacheCutoff]);
}

export function pruneArtifacts(
  db: Database,
  input: {
    policy?: RetentionPolicy;
    now?: number;
    dryRun?: boolean;
    automatic?: boolean;
  } = {},
): RetentionReport {
  const policy = input.policy ?? DEFAULT_RETENTION;
  if (
    !Number.isInteger(policy.days) ||
    policy.days < 1 ||
    policy.days > 3650 ||
    typeof policy.enabled !== "boolean"
  )
    throw new Error("invalid database retention policy");
  const now = input.now ?? Date.now();
  if (!Number.isFinite(now)) throw new Error("invalid retention clock");
  const at = new Date(now).toISOString();
  const cutoff = new Date(now - policy.days * DAY).toISOString();
  const old =
    "r.status = 'completed' AND r.finished_at IS NOT NULL AND julianday(r.finished_at) < julianday(?) AND julianday(r.updated_at) < julianday(?)";
  const eligible = `${old} AND NOT (${PROTECTED})`;
  return db
    .transaction(() => {
      const report: RetentionReport = {
        status: input.dryRun ? "dry-run" : "pruned",
        cutoff,
        report_scope: input.automatic && !input.dryRun ? "sampled" : "complete",
        eligible: { rows: 0, payload_bytes: 0 },
        protected_runs: 0,
        deleted: { rows: 0, payload_bytes: 0 },
        remaining: 0,
        oversized: { rows: 0, payload_bytes: 0 },
        deferred_rows: 0,
        tombstoned_remaining: { rows: 0, payload_bytes: 0 },
      };
      if (input.automatic && !policy.enabled) {
        report.status = "disabled";
        return report;
      }
      if (input.automatic) {
        const previous = db.query("SELECT last_at FROM artifact_maintenance WHERE name = 'daily'").get() as {
          last_at: string;
        } | null;
        if (previous && now - Date.parse(previous.last_at) < DAY) {
          report.status = "not-due";
          return report;
        }
      }
      if (input.automatic && !input.dryRun) {
        pruneAutomaticArtifacts(db, report, at, old);
        db.run(
          "INSERT INTO artifact_maintenance(name,last_at) VALUES ('daily',?) ON CONFLICT(name) DO UPDATE SET last_at = excluded.last_at",
          [at],
        );
        return report;
      }
      report.protected_runs = (
        db.query(`SELECT count(*) AS n FROM runs r WHERE ${old} AND (${PROTECTED})`).get(cutoff, cutoff) as {
          n: number;
        }
      ).n;
      let budget = ROW_BUDGET;
      for (const table of ARTIFACTS) {
        const column = table === "run_inputs" ? "payload_json" : "text";
        const from = ` FROM ${table} a JOIN runs r ON r.id = a.run_id WHERE ${eligible}`;
        const total = db
          .query(
            `SELECT count(*) AS rows, COALESCE(sum(length(CAST(a.${column} AS BLOB))),0) AS payload_bytes${from}`,
          )
          .get(cutoff, cutoff) as { rows: number; payload_bytes: number };
        report.eligible.rows += total.rows;
        report.eligible.payload_bytes += total.payload_bytes;
        const oversized = db
          .query(
            `SELECT count(*) AS rows, COALESCE(sum(length(CAST(a.${column} AS BLOB))),0) AS payload_bytes${from} AND length(CAST(a.${column} AS BLOB)) > ?`,
          )
          .get(cutoff, cutoff, BYTE_BUDGET) as { rows: number; payload_bytes: number };
        report.oversized.rows += oversized.rows;
        report.oversized.payload_bytes += oversized.payload_bytes;
        if (input.dryRun || budget === 0) continue;
        // Each query admits only a row that fits. Too-large older rows cannot
        // hide later small rows behind a LIMIT or consume the deletion budget.
        while (budget > 0) {
          const row = db
            .query(
              `SELECT a.rowid AS rowid, a.run_id, length(CAST(a.${column} AS BLOB)) AS bytes${from} AND length(CAST(a.${column} AS BLOB)) <= ? ORDER BY r.finished_at, r.id, a.rowid LIMIT 1`,
            )
            .get(cutoff, cutoff, BYTE_BUDGET - report.deleted.payload_bytes) as {
            rowid: number;
            run_id: string;
            bytes: number;
          } | null;
          if (!row) break;
          // This tombstone expires the complete logical response artifact, not
          // just this row. Physical remnants stay inaccessible and drain later.
          db.run(
            "INSERT INTO artifact_expiry(run_id, artifact, expired_at) VALUES (?,?,?) ON CONFLICT DO NOTHING",
            [row.run_id, table, at],
          );
          db.run(`DELETE FROM ${table} WHERE rowid = ?`, [row.rowid]);
          report.deleted.rows++;
          report.deleted.payload_bytes += row.bytes;
          budget--;
        }
      }
      report.deferred_rows = report.eligible.rows - report.deleted.rows - report.oversized.rows;
      // Count all logically expired physical remnants, even if a new workflow
      // currently protects them from this batch's deletion eligibility.
      for (const table of ARTIFACTS) {
        if (!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'artifact_expiry'").get())
          break;
        const column = table === "run_inputs" ? "payload_json" : "text";
        const remnants = db
          .query(
            `SELECT count(*) AS rows, COALESCE(sum(length(CAST(a.${column} AS BLOB))),0) AS payload_bytes FROM ${table} a JOIN artifact_expiry e ON e.run_id = a.run_id AND e.artifact = ?`,
          )
          .get(table) as { rows: number; payload_bytes: number };
        report.tombstoned_remaining.rows += remnants.rows;
        report.tombstoned_remaining.payload_bytes += remnants.payload_bytes;
      }
      report.remaining = report.eligible.rows - report.deleted.rows;
      if (input.automatic && !input.dryRun)
        db.run(
          "INSERT INTO artifact_maintenance(name,last_at) VALUES ('daily',?) ON CONFLICT(name) DO UPDATE SET last_at = excluded.last_at",
          [at],
        );
      return report;
    })
    [input.dryRun ? "deferred" : "immediate"]();
}

/** Operator-only: no stale-heartbeat inference grants compaction authority. */
export function compactDatabase(db: Database, confirmed: boolean): void {
  if (!confirmed) throw new Error("database compaction requires --confirm; stop all Revu processes first");
  if (db.inTransaction) throw new Error("database compaction requires an idle connection");
  const busy = db
    .query(
      "SELECT 1 FROM runs WHERE status = 'running' UNION ALL SELECT 1 FROM service_leases UNION ALL SELECT 1 FROM pr_review_leases UNION ALL SELECT 1 FROM scan_leases UNION ALL SELECT 1 FROM feedback_claims UNION ALL SELECT 1 FROM command_effect_leases UNION ALL SELECT 1 FROM pr_commands WHERE status IN ('pending','claimed') OR delivery_owner IS NOT NULL UNION ALL SELECT 1 FROM webhook_deliveries WHERE status IN ('pending_ack','queued','running','deferred') UNION ALL SELECT 1 FROM tui_actions WHERE phase IN ('prepared','undoing') OR cleanup_pending = 1 OR cleanup_conflict = 1 OR (phase = 'committed' AND apply_synced = 0) OR (phase = 'undone' AND undo_synced = 0) LIMIT 1",
    )
    .get();
  if (busy)
    throw new Error(
      "database compaction refused: active runs, workflows or leases; stop Revu and settle work first",
    );
  const check = db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
  if (check.busy) throw new Error("database compaction refused: database is busy");
  // SQLite itself serializes VACUUM against other writers. Operator confirmation
  // additionally asserts that no new Revu workflow can start during maintenance.
  db.exec("VACUUM");
}
