import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDatabasePrune } from "../src/cli/database-maintenance.ts";
import { runRunsInspectCommand } from "../src/cli/runs-inspect.ts";
import { ConfigSchema } from "../src/config.ts";
import { StateDb } from "../src/state/db.ts";
import { ArtifactsExpiredError, pruneArtifacts } from "../src/state/retention.ts";

const NOW = Date.parse("2026-11-06T12:00:00.000Z");
const OLD = "2026-09-01T12:00:00.000Z";
const CUTOFF = "2026-10-07T12:00:00.000Z";
async function fixture(run: (state: StateDb, sql: Database, path: string) => Promise<void> | void) {
  const dir = await mkdtemp(join(tmpdir(), "revu-retention-"));
  const path = join(dir, "state.db");
  const state = await StateDb.open(path);
  const sql = new Database(path);
  sql.exec("PRAGMA foreign_keys=ON");
  try {
    await run(state, sql, path);
  } finally {
    sql.close();
    state.close();
    await rm(dir, { recursive: true, force: true });
  }
}
function seed(
  sql: Database,
  id: string,
  status = "completed",
  finished: string | null = OLD,
  updated: string | null = OLD,
  bytes = 8,
) {
  sql.run(
    "INSERT INTO runs(id,repo,pr,mode,started_at,finished_at,updated_at,status,cost_usd,cost_complete) VALUES (?, 'local/abcdef123456', 1, 'pr', ?, ?, ?, ?, 1.25, 1)",
    [id, OLD, finished, updated, status],
  );
  sql.run(
    "INSERT INTO run_inputs(run_id,repo,digest,payload_json,created_at) VALUES (?, 'local/abcdef123456', ?, ?, ?)",
    [id, "a".repeat(64), "x".repeat(bytes), OLD],
  );
  sql.run("INSERT INTO reviewer_outputs(run_id,task_id,text,truncated) VALUES (?, 'task', 'é', 0)", [id]);
}
function receipt(sql: Database, id: string, run: string | null, status: string, acked: string | null = OLD) {
  sql.run(
    "INSERT INTO prs(repo,number,updated_at) VALUES ('local/abcdef123456',1,?) ON CONFLICT DO NOTHING",
    [OLD],
  );
  sql.run(
    "INSERT INTO pr_commands(repo,pr,comment_id,command,actor,target_head,body_digest,created_at,updated_at,status,run_id,acked_at) VALUES ('local/abcdef123456',1,?,'fix','owner','head','digest',?,?,?, ?,?)",
    [id, OLD, OLD, status, run, acked],
  );
}

test("retention configuration defaults, opt-out and strict bounds", () => {
  expect(ConfigSchema.parse({}).retention).toEqual({ enabled: true, days: 30 });
  expect(ConfigSchema.parse({ retention: { enabled: false, days: 90 } }).retention).toEqual({
    enabled: false,
    days: 90,
  });
  for (const retention of [
    { days: 0 },
    { days: 3651 },
    { days: 1.5 },
    { days: "30" },
    { enabled: "false" },
    { typo: true },
  ])
    expect(ConfigSchema.safeParse({ retention }).success).toBe(false);
});

test("only old completed artifacts expire; summaries, events, provenance and benchmark bytes survive", () =>
  fixture((state, sql) => {
    seed(sql, "old");
    for (const status of ["running", "partial", "failed", "aborted", "refused"]) seed(sql, status, status);
    seed(sql, "equal", "completed", CUTOFF);
    seed(sql, "recent-update", "completed", OLD, CUTOFF);
    seed(sql, "unfinished", "completed", null);
    seed(sql, "bad-time", "completed", "bad-time");
    sql.run("INSERT INTO run_events VALUES ('old',1,'{}')");
    sql.run(
      "INSERT INTO reviewer_instances(run_id,reviewer,chunk,sample,provenance_json) VALUES ('old','correctness',0,0,'{}')",
    );
    sql.run(
      "INSERT INTO benchmark_snapshots(run_id,repo,scope,captured_at,complete,payload_json,digest) VALUES ('old','local/abcdef123456','full',?,1,'{}',?)",
      [OLD, "a".repeat(64)],
    );
    const before = sql.query("SELECT * FROM runs ORDER BY id").all();
    const dry = state.pruneArtifacts({ now: NOW, dryRun: true });
    expect(dry.eligible).toEqual({ rows: 2, payload_bytes: 10 });
    expect(dry.deleted.rows).toBe(0);
    expect(sql.query("SELECT * FROM artifact_expiry").all()).toEqual([]);
    const result = state.pruneArtifacts({ now: NOW });
    expect(result.deleted).toEqual(dry.eligible);
    expect(result.remaining).toBe(0);
    expect(sql.query("SELECT * FROM runs ORDER BY id").all()).toEqual(before);
    for (const table of ["run_events", "reviewer_instances", "benchmark_snapshots"])
      expect((sql.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n).toBe(1);
    expect(() => state.getRunInput("old", "local/abcdef123456", "a".repeat(64))).toThrow(
      ArtifactsExpiredError,
    );
    expect(() => state.listReviewerOutputs("old")).toThrow(ArtifactsExpiredError);
    expect(() => state.putReviewerOutput("old", "task", { text: "resurrect", candidate_count: 0 })).toThrow(
      ArtifactsExpiredError,
    );
    expect(state.listReviewerOutputs("running")).toHaveLength(1);
  }));

test("pending exact command dependency protects only its run, not historical unrelated runs", () =>
  fixture((state, sql) => {
    seed(sql, "protected");
    seed(sql, "free");
    receipt(sql, "1", "protected", "failed", null);
    receipt(sql, "2", null, "failed");
    const report = state.pruneArtifacts({ now: NOW });
    expect(report.protected_runs).toBe(1);
    expect(report.deleted.rows).toBe(2);
    expect(state.listReviewerOutputs("protected")).toHaveLength(1);
    sql.run("UPDATE pr_commands SET acked_at = ? WHERE comment_id='1'", [OLD]);
    expect(state.pruneArtifacts({ now: NOW }).deleted.rows).toBe(2);
  }));

test("pending command without run reference protects its PR until settlement", () =>
  fixture((state, sql) => {
    seed(sql, "old");
    receipt(sql, "1", null, "claimed", null);
    expect(state.pruneArtifacts({ now: NOW }).deleted.rows).toBe(0);
    sql.run("UPDATE pr_commands SET status='failed',acked_at=?", [OLD]);
    expect(state.pruneArtifacts({ now: NOW }).deleted.rows).toBe(2);
  }));

test("learning journal and review/feedback leases protect source dependencies", () =>
  fixture((state, sql) => {
    seed(sql, "learning");
    seed(sql, "free");
    sql.run(
      "INSERT INTO tui_actions(id,request_id,session_id,repo,pr,fingerprint,run_id,finding_id,author,outcome,phase,expected_revision,before_json,request_json,created_at,updated_at) VALUES ('a','req','s','local/abcdef123456',1,'fp','learning','f','owner','rejected','prepared',0,'{}','{}',?,?)",
      [OLD, OLD],
    );
    expect(state.pruneArtifacts({ now: NOW }).deleted.rows).toBe(2);
    sql.run("UPDATE tui_actions SET phase='committed',apply_synced=1");
    sql.run("INSERT INTO feedback_claims VALUES ('local/abcdef123456',1,'owner',?,?)", [OLD, OLD]);
    expect(state.pruneArtifacts({ now: NOW }).deleted.rows).toBe(0);
    sql.exec("DELETE FROM feedback_claims");
    sql.run("INSERT INTO pr_review_leases VALUES ('local/abcdef123456',1,'owner',?,?)", [OLD, OLD]);
    expect(state.pruneArtifacts({ now: NOW }).deleted.rows).toBe(0);
    sql.exec("DELETE FROM pr_review_leases");
    expect(state.pruneArtifacts({ now: NOW }).deleted.rows).toBe(2);
  }));

test("daily cross-connection claim, row bounds, opt-out and backlog drain", () =>
  fixture(async (state, sql, path) => {
    for (let i = 0; i < 120; i++) seed(sql, `run-${i}`);
    expect(
      state.pruneArtifacts({ now: NOW, automatic: true, policy: { days: 30, enabled: false } }).status,
    ).toBe("disabled");
    expect(sql.query("SELECT * FROM artifact_maintenance").all()).toEqual([]);
    const first = state.pruneArtifacts({ now: NOW, automatic: true });
    expect(first.deleted.rows).toBe(100);
    expect(first.remaining).toBe(140);
    const other = await StateDb.open(path);
    try {
      expect(other.pruneArtifacts({ now: NOW, automatic: true }).status).toBe("not-due");
      expect(other.pruneArtifacts({ now: NOW + 86_400_000, automatic: true }).deleted.rows).toBe(100);
      expect(other.pruneArtifacts({ now: NOW + 86_400_001 }).remaining).toBe(0);
    } finally {
      other.close();
    }
  }));

test("payload byte budget bounds large saved inputs", () =>
  fixture((state, sql) => {
    for (let i = 0; i < 4; i++) seed(sql, `big-${i}`, "completed", OLD, OLD, 8_000_000);
    const result = state.pruneArtifacts({ now: NOW });
    expect(result.deleted.payload_bytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(result.remaining).toBeGreaterThan(0);
    expect((sql.query("SELECT count(*) AS n FROM run_inputs").get() as { n: number }).n).toBe(2);
  }));

test("failed deletion rolls back tombstones and daily claim; routine failure stays nonfatal", () =>
  fixture((state, sql) => {
    seed(sql, "old");
    sql.exec(
      "CREATE TRIGGER fail_delete BEFORE DELETE ON run_inputs BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
    expect(() => state.pruneArtifacts({ now: NOW, automatic: true })).toThrow();
    expect(sql.query("SELECT * FROM artifact_expiry").all()).toEqual([]);
    expect(sql.query("SELECT * FROM artifact_maintenance").all()).toEqual([]);
    expect(sql.query("SELECT * FROM artifact_scan_cursors").all()).toEqual([]);
    expect(() =>
      state.automaticMaintenance({ days: 30, enabled: true }, () => {
        throw new Error("sink");
      }),
    ).not.toThrow();
    sql.exec("DROP TRIGGER fail_delete");
    expect(state.pruneArtifacts({ now: NOW, automatic: true }).deleted.rows).toBe(2);
  }));

test("read-only preview leaves source bytes unchanged and inspection labels expired responses", () =>
  fixture(async (state, sql, path) => {
    seed(sql, "old");
    sql.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const before = await Bun.file(path).arrayBuffer();
    const preview = await StateDb.openReadOnly(path);
    try {
      expect(preview.pruneArtifacts({ now: NOW, dryRun: true }).eligible.rows).toBe(2);
    } finally {
      preview.close();
    }
    expect(await Bun.file(path).arrayBuffer()).toEqual(before);
    state.pruneArtifacts({ now: NOW });
    let output = "";
    expect(
      (
        await runRunsInspectCommand({
          runId: "old",
          includeOutput: true,
          state,
          stdout: (text) => {
            output = text;
          },
        })
      ).exitCode,
    ).toBe(0);
    expect(JSON.parse(output).reviewer_outputs.unavailable).toBe("artifacts-expired");
  }));

test("compaction requires explicit confirmation and refuses active work/leases", () =>
  fixture(async (state, sql) => {
    expect(() => state.compactDatabase()).toThrow("requires --confirm");
    seed(sql, "running", "running");
    expect(() => state.compactDatabase(true)).toThrow("active");
    sql.exec("UPDATE runs SET status='completed'");
    sql.run("INSERT INTO service_leases VALUES ('webhook-worker','owner',?)", [OLD]);
    expect(() => state.compactDatabase(true)).toThrow("active");
    sql.exec("DELETE FROM service_leases");
    expect(() => state.compactDatabase(true)).not.toThrow();
    await expect(runDatabasePrune({ compact: true, state })).rejects.toThrow("requires --confirm");
    await expect(runDatabasePrune({ compact: true, confirm: true, dryRun: true, state })).rejects.toThrow(
      "cannot be combined",
    );
  }));

test("database CLI opt-out, dry-run and invalid combinations stay sandboxed", () =>
  fixture(async (state, sql, path) => {
    seed(sql, "cli-old");
    const config = join(path, "..", "disabled.toml");
    await Bun.write(config, "[retention]\nenabled = false\n");
    const invoke = async (args: string[]) => {
      const proc = Bun.spawn([process.execPath, "src/cli/index.ts", "--config", config, ...args], {
        env: { ...process.env, REVU_STATE_PATH: path },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { code, stdout, stderr };
    };
    const help = await invoke(["prune", "--help"]);
    expect(help.stdout).toContain("--database");
    expect(help.stdout).toContain("--compact");
    const dry = await invoke(["prune", "--database", "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.stdout).eligible.rows).toBe(2);
    expect(state.listReviewerOutputs("cli-old")).toHaveLength(1);
    expect((await invoke(["prune", "--compact", "--confirm"])).code).toBe(1);
    const applied = await invoke(["prune", "--database"]);
    expect(applied.code).toBe(0);
    expect(JSON.parse(applied.stdout).deleted.rows).toBe(2);
    expect(() => state.listReviewerOutputs("cli-old")).toThrow(ArtifactsExpiredError);
  }));

test("compaction refuses queued webhook work and unsynced learning actions", () =>
  fixture((state, sql) => {
    seed(sql, "old");
    sql.run(
      "INSERT INTO webhook_deliveries(delivery_id,event,repo,pr,comment_id,actor,body_digest,command,created_at,received_at,status,updated_at) VALUES ('d','issue_comment','local/abcdef123456',1,'1','owner','digest','fix',?,?,'queued',?)",
      [OLD, OLD, OLD],
    );
    expect(() => state.compactDatabase(true)).toThrow("active");
    sql.exec("DELETE FROM webhook_deliveries");
    sql.run(
      "INSERT INTO tui_actions(id,request_id,session_id,repo,pr,fingerprint,run_id,finding_id,author,outcome,phase,expected_revision,before_json,request_json,created_at,updated_at) VALUES ('a','req','s','local/abcdef123456',1,'fp','old','f','owner','rejected','committed',0,'{}','{}',?,?)",
      [OLD, OLD],
    );
    expect(() => state.compactDatabase(true)).toThrow("active");
    sql.exec("UPDATE tui_actions SET apply_synced=1");
    expect(() => state.compactDatabase(true)).not.toThrow();
  }));

test("whole response artifact expires atomically while row-bounded physical remnants drain", () =>
  fixture((state, sql) => {
    seed(sql, "many-outputs");
    for (let i = 0; i < 150; i++)
      state.putReviewerOutput("many-outputs", `task-${i}`, { text: "detail", candidate_count: 0 });
    const accounting = sql.query("SELECT * FROM runs WHERE id='many-outputs'").get();
    const first = state.pruneArtifacts({ now: NOW });
    expect(first.deleted.rows).toBe(100);
    expect(first.remaining).toBe(52);
    expect(first.tombstoned_remaining).toEqual({ rows: 52, payload_bytes: 52 * 6 });
    expect(first.deferred_rows).toBe(52);
    expect(() => state.listReviewerOutputs("many-outputs")).toThrow(ArtifactsExpiredError);
    expect(() =>
      state.putReviewerOutput("many-outputs", "late", { text: "late", candidate_count: 0 }),
    ).toThrow(ArtifactsExpiredError);
    expect(sql.query("SELECT * FROM runs WHERE id='many-outputs'").get()).toEqual(accounting);
    const second = state.pruneArtifacts({ now: NOW });
    expect(second.deleted.rows).toBe(52);
    expect(second.tombstoned_remaining.rows).toBe(0);
    expect(second.remaining).toBe(0);
    expect(() => state.listReviewerOutputs("many-outputs")).toThrow(ArtifactsExpiredError);
    expect(sql.query("SELECT * FROM runs WHERE id='many-outputs'").get()).toEqual(accounting);
  }));

test("byte-bounded response expiry skips non-fitting older rows and later reclaims remnants", () =>
  fixture((state, sql) => {
    seed(sql, "a-responses");
    sql.run("UPDATE reviewer_outputs SET text=? WHERE run_id='a-responses'", ["x".repeat(9_000_000)]);
    sql.run(
      "INSERT INTO reviewer_outputs(run_id,task_id,text,truncated) VALUES ('a-responses','second',?,0)",
      ["x".repeat(9_000_000)],
    );
    seed(sql, "z-small");
    const before = sql.query("SELECT * FROM runs ORDER BY id").all();
    const first = state.pruneArtifacts({ now: NOW });
    expect(first.deleted.payload_bytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(first.deleted.rows).toBe(4);
    expect(first.remaining).toBe(1);
    expect(first.deferred_rows).toBe(1);
    expect(first.oversized.rows).toBe(0);
    expect(first.tombstoned_remaining).toEqual({ rows: 1, payload_bytes: 9_000_000 });
    expect(() => state.listReviewerOutputs("a-responses")).toThrow(ArtifactsExpiredError);
    expect(() => state.listReviewerOutputs("z-small")).toThrow(ArtifactsExpiredError);
    const second = state.pruneArtifacts({ now: NOW });
    expect(second.deleted.payload_bytes).toBe(9_000_000);
    expect(second.tombstoned_remaining.rows).toBe(0);
    expect(sql.query("SELECT * FROM runs ORDER BY id").all()).toEqual(before);
  }));

test("legacy oversized rows are reported and never starve later eligible responses", () =>
  fixture((state, sql) => {
    seed(sql, "a-oversized");
    sql.run("UPDATE reviewer_outputs SET text=? WHERE run_id='a-oversized'", ["x".repeat(17_000_000)]);
    // Legacy response rows lack the modern writer's 16-KiB cap.
    seed(sql, "z-free");
    const dry = state.pruneArtifacts({ now: NOW, dryRun: true });
    expect(dry.oversized).toEqual({ rows: 1, payload_bytes: 17_000_000 });
    expect(dry.deleted.rows).toBe(0);
    const first = state.pruneArtifacts({ now: NOW });
    expect(first.deleted.rows).toBe(3);
    expect(first.remaining).toBe(1);
    expect(first.oversized).toEqual(dry.oversized);
    expect(first.deferred_rows).toBe(0);
    expect(first.deleted.payload_bytes).toBe(18);
    expect(() => state.listReviewerOutputs("z-free")).toThrow(ArtifactsExpiredError);
    // No response row was removed for this run, so it remains logically available.
    expect(
      sql
        .query("SELECT 1 FROM artifact_expiry WHERE run_id='a-oversized' AND artifact='reviewer_outputs'")
        .get(),
    ).toBeNull();
    const again = state.pruneArtifacts({ now: NOW });
    expect(again.deleted.rows).toBe(0);
    expect(again.oversized.rows).toBe(1);
  }));

test("automatic windows bound SQL work, advance past protected rows, and explicit reports remain complete", () =>
  fixture((state, sql) => {
    for (let i = 0; i < 205; i++) {
      seed(sql, `blocked-${i}`);
      receipt(sql, String(i), `blocked-${i}`, "failed", null);
    }
    seed(sql, "later-free");
    const query = sql.query.bind(sql);
    const statements: string[] = [];
    const traced = spyOn(sql, "query").mockImplementation((...args: Parameters<Database["query"]>) => {
      statements.push(args[0]);
      return query(...args);
    });
    let first: ReturnType<typeof pruneArtifacts>;
    try {
      first = pruneArtifacts(sql, { now: NOW, automatic: true });
    } finally {
      traced.mockRestore();
    }
    expect(first.report_scope).toBe("sampled");
    expect(first.scanned_rows).toBe(400);
    expect(first.protected_runs).toBe(200);
    expect(first.deleted.rows).toBe(0);
    expect(statements.some((s) => /count\(|sum\(|ORDER BY r\./i.test(s))).toBe(false);
    // Every emitted automatic SELECT is a bounded rowid window or indexed point
    // probe. In particular, protection checks may not scan command/journal history.
    for (const statement of new Set(statements)) {
      const parameters = statement.includes("rowid >")
        ? [0, 200]
        : statement.includes("AS protected")
          ? [1, CUTOFF, CUTOFF]
          : statement.includes("JOIN artifact_expiry")
            ? ["run_inputs", 1]
            : statement.includes("last_rowid")
              ? ["run_inputs"]
              : [];
      const plan = query(`EXPLAIN QUERY PLAN ${statement}`).all(...parameters) as { detail: string }[];
      expect(plan.map((row) => row.detail).join("\n")).not.toMatch(/SCAN |TEMP B-TREE/);
    }
    const dry = state.pruneArtifacts({ now: NOW, dryRun: true });
    expect(dry.report_scope).toBe("complete");
    expect(dry.protected_runs).toBe(205);
    expect(dry.eligible.rows).toBe(2);
    expect(state.pruneArtifacts({ now: NOW + 86_400_000, automatic: true }).deleted.rows).toBe(2);
    expect(state.listReviewerOutputs("blocked-0")).toHaveLength(1);
    sql.run("UPDATE pr_commands SET acked_at=?", [OLD]);
    const revisited = state.pruneArtifacts({ now: NOW + 2 * 86_400_000, automatic: true });
    expect(revisited.deleted.rows).toBe(100);
    expect(revisited.scanned_rows).toBe(400);
  }));

test("automatic reports sample oversized rows and protected remnants without truncating explicit totals", () =>
  fixture((state, sql) => {
    seed(sql, "oversized");
    sql.run("UPDATE reviewer_outputs SET text=?", ["x".repeat(17_000_000)]);
    seed(sql, "protected-remnant");
    receipt(sql, "1", "protected-remnant", "failed", null);
    sql.run("INSERT INTO artifact_expiry VALUES ('protected-remnant','reviewer_outputs',?)", [OLD]);
    for (let i = 0; i < 450; i++) seed(sql, `free-${i}`);
    const first = state.pruneArtifacts({ now: NOW, automatic: true });
    expect(first.scanned_rows).toBe(400);
    expect(first.eligible.rows).toBe(398);
    expect(first.oversized).toEqual({ rows: 1, payload_bytes: 17_000_000 });
    expect(first.deleted.rows).toBe(100);
    expect(first.deleted.payload_bytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(first.remaining).toBe(298);
    const dry = state.pruneArtifacts({ now: NOW, automatic: true, dryRun: true });
    // Same-day automatic dry-run remains not-due; explicit previews always report all.
    expect(dry.status).toBe("not-due");
    const explicit = state.pruneArtifacts({ now: NOW, dryRun: true });
    expect(explicit.report_scope).toBe("complete");
    expect(explicit.eligible.rows).toBe(802);
    expect(explicit.oversized.rows).toBe(1);
    expect(explicit.tombstoned_remaining).toEqual({ rows: 1, payload_bytes: 2 });
    // Wrap the window to prove protected remnants are counted without deleting them.
    sql.run("UPDATE artifact_scan_cursors SET last_rowid=0");
    const protectedReport = state.pruneArtifacts({ now: NOW + 86_400_000, automatic: true });
    expect(protectedReport.protected_runs).toBe(1);
    expect(protectedReport.tombstoned_remaining).toEqual({ rows: 1, payload_bytes: 2 });
  }));

test("automatic cache cleanup uses bounded advancing windows; explicit seven-day pruning stays complete", () =>
  fixture((state, sql) => {
    for (let i = 0; i < 250; i++)
      sql.run(
        "INSERT INTO chunk_results(chunk_key,repo,run_id,created_at,findings_json,usage_json,verified) VALUES (?,'local/abcdef123456','cache',?,'[]','{}',1)",
        [String(i), i < 100 ? new Date(NOW).toISOString() : OLD],
      );
    const first = state.pruneArtifacts({ now: NOW, automatic: true });
    expect(first.status).toBe("pruned");
    expect((sql.query("SELECT count(*) AS n FROM chunk_results").get() as { n: number }).n).toBe(250);
    state.pruneArtifacts({ now: NOW + 86_400_000, automatic: true });
    expect((sql.query("SELECT count(*) AS n FROM chunk_results").get() as { n: number }).n).toBe(150);
    expect(state.pruneChunkResults(new Date(NOW - 7 * 86_400_000).toISOString())).toBe(50);
    expect((sql.query("SELECT count(*) AS n FROM chunk_results").get() as { n: number }).n).toBe(100);
  }));

test("automatic maintenance never falls through to unbounded explicit cache pruning", () =>
  fixture((state, sql) => {
    seed(sql, "old");
    for (let i = 0; i < 250; i++)
      sql.run(
        "INSERT INTO chunk_results(chunk_key,repo,run_id,created_at,findings_json,usage_json,verified) VALUES (?,'local/abcdef123456','cache',?,'[]','{}',1)",
        [String(i), OLD],
      );
    const explicit = spyOn(state, "pruneChunkResults");
    const warnings: string[] = [];
    try {
      state.automaticMaintenance({ enabled: true, days: 30 }, (message) => warnings.push(message));
      expect(explicit).not.toHaveBeenCalled();
      expect((sql.query("SELECT count(*) AS n FROM chunk_results").get() as { n: number }).n).toBe(150);
      expect(warnings[0]).toContain("not whole-backlog totals");
    } finally {
      explicit.mockRestore();
    }
  }));
