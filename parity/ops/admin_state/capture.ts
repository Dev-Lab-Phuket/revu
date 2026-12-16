import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync, utimesSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";

const workspace = resolve(import.meta.dir, "../../..");
const root = mkdtempSync(join(tmpdir(), "revu-admin-state-capture-"));
const cli = join(workspace, "src/cli/index.ts");
const windows: Record<string, unknown> = {};
const stamp = "2099-01-02T00:00:00.000Z";
const expired = "2000-01-02T00:00:00.000Z";
const token = "ghp_" + "a".repeat(36);
const reference = join(import.meta.dir, "../../../crates/revu/tests/golden/admin_state/reference.json");

function run(name: string, args: string[], cwd: string, env: Record<string, string>, fixture?: (db: Database) => void) {
  const dir = join(root, name);
  mkdirSync(dir);
  const home = join(dir, "home");
  const tmp = join(dir, "tmp");
  const state = join(dir, "state.db");
  mkdirSync(home);
  mkdirSync(tmp);
  const child = (extra: string[], overrides: Record<string, string> = {}) => Bun.spawnSync({
    cmd: [process.execPath, cli, ...extra], cwd,
    env: { PATH: `${join(root, "bin")}:/usr/bin:/bin`, HOME: home, XDG_CONFIG_HOME: join(dir, "config"),
      XDG_CACHE_HOME: join(dir, "cache"), XDG_STATE_HOME: join(dir, "xdg-state"), TMPDIR: tmp, REVU_STATE_PATH: state, CI: "1", ...overrides },
  });
  if (fixture) {
    const empty = child(["runs", "--json"]);
    if (empty.exitCode !== 0) throw new Error(empty.stderr.toString());
    const db = new Database(state);
    try { fixture(db); } finally { db.close(); }
  }
  const stale = join(tmp, "revu-worktree-stale");
  if (name.startsWith("prune-")) {
    mkdirSync(stale);
    utimesSync(stale, new Date(expired), new Date(expired));
  }
  if (name === "doctor-healthy") mkdirSync(join(tmp, "revu-pr-orphan"));
  if (name === "doctor-degraded") rmSync(tmp, { recursive: true });
  const result = child(args, env);
  const normalize = (text: string) => text.replaceAll(dir, "<sandbox>")
    .replace(/\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\d\.\d{3}Z/g, (value) => [stamp, expired].includes(value) ? value : "<clock>")
    .replace(/; age \d+[smh], updated \d+[smh]/g, "; age <clock>, updated <clock>")
    .replace(/, age \d+[smh], updated \d+[smh]/g, ", age <clock>, updated <clock>");
  const stdout = normalize(result.stdout.toString());
  let output: unknown = stdout;
  try { output = JSON.parse(stdout); } catch { /* human output */ }
  let persisted: unknown;
  try {
    readFileSync(state);
    const db = new Database(state, { readonly: true });
    try { persisted = {
      runs: db.query("SELECT id FROM runs ORDER BY id").values(),
      cache: db.query("SELECT chunk_key FROM chunk_results ORDER BY chunk_key").values(),
      outputs: db.query("SELECT task_id FROM reviewer_outputs ORDER BY task_id").values(),
    }; } finally { db.close(); }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  windows[name] = { args, stdout: output, stderr: normalize(result.stderr.toString()), status: result.exitCode, persisted,
    ...(name.startsWith("prune-") ? { stale_retained: existsSync(stale) } : {}) };
}
function seed(db: Database) {
  const insert = db.prepare("INSERT INTO runs (id,repo,mode,started_at,finished_at,updated_at,status,planned,completed,successful,failed,tokens_input,tokens_cache_read,tokens_output,cost_usd,cost_complete,instance_stats_json,skipped_json) VALUES (?, ?, 'branch', ?, ?, ?, ?, ?, 2, 1, 1, 19, 0, 3, 0.12, 0, ?, ?)");
  const instance = { reviewer: "correctness", chunk: 0, sample: 1, tokens_est: 7, task_id: "task", model: `model/${token}`,
    usage_detail_complete: false, cache_read_complete: false, endpoint: "actual", fallback_from: "original", read_targets: { caller: 2, other_changed: 0, chunk: 0, unrelated: 0, unknown: 0 } };
  insert.run("run-new", "o/r", stamp, stamp, stamp, "completed", 2, JSON.stringify([instance]), '{"guidelines":2}');
  insert.run("run-other", "other/r", stamp, stamp, stamp, "completed", 0, "[]", "{}");
  insert.run("run-old", "o/r", expired, "2000-01-02T00:00:10.000Z", expired, "completed", 2, "[]", "{}");
  db.query("INSERT INTO decisions(id,run_id,repo,question,subject_key,state_digest,state_json,model,mode,used,latency_ms,created_at) VALUES ('decision','run-new','o/r','gate','x',?,'{}','m','active',1,12,?)").run("0".repeat(64), stamp);
  const cache = db.prepare("INSERT INTO chunk_results(chunk_key,repo,run_id,created_at,findings_json,usage_json,verified) VALUES (?,?, 'run-new',?, '[]','{}',1)");
  cache.run("cache-old", "o/r", expired);
  cache.run("cache-other", "other/r", stamp);
  db.query("INSERT INTO reviewer_outputs VALUES ('run-new', 'task', ?, 1, 0), ('run-old', 'old-output', 'expired', NULL, 0)").run(`Bearer retained-secret ${token}`);
  const event = { type: "run.started", ts: stamp, run_id: "run-new", mode: "branch", repo: "o/r", profile: "standard", reason: `Bearer event-secret`,
    plan: { reviewers: ["correctness"], chunks: 1, samples: { correctness: 1 }, review_runs: 1, verify: false }, rerun: { chunks: [{ version: 9 }, { version: 2, chunk: { id: "legacy", files: [`x/${token}.ts`] } }] } };
  db.query("INSERT INTO run_events VALUES ('run-new', 1, ?)").run(JSON.stringify(event));
}
function doctorSeed(db: Database) {
  seed(db);
  db.query("INSERT INTO runs(id,repo,mode,started_at,updated_at,status,planned,completed) VALUES ('stalled','o/r','branch',?,?,'running',8,2),('progress','o/r','branch',?,?,'running',8,1)").run(expired, expired, stamp, stamp);
}

try {
  mkdirSync(join(root, "bin"));
  const gh = join(root, "bin", "gh");
  writeFileSync(gh, '#!/bin/sh\n[ "$1 $2" = "auth status" ] || exit 98\nif [ "${DOCTOR_FAKE_DENY:-}" = 1 ]; then printf "gh auth status failed\\n" >&2; exit 1; fi\nprintf "gh ok\\n"\n');
  chmodSync(gh, 0o755);
  const ghConfig = join(root, "doctor.toml");
  const badConfig = join(root, "doctor-bad.toml");
  writeFileSync(ghConfig, '[engine.direct.endpoints.fixture]\ntransport = "anthropic"\nbase_url = "http://127.0.0.1:1"\nmax_tokens = 512\n[engine.direct.models]\n"**" = "fixture"\n');
  writeFileSync(badConfig, "");
  for (const days of ["0", "-1", "1.5", "nonnumeric"]) run(`days-${days}`, ["runs", `--days=${days}`], root, {});
  run("runs-json", ["runs", "--repo", "O/R", "--json"], root, {}, seed);
  run("runs-table", ["runs", "--repo", "O/R"], root, {}, seed);
  run("runs-empty", ["runs", "--repo", "no/match", "--json"], root, {}, seed);
  run("inspect", ["runs", "inspect", "run-new"], root, {}, seed);
  run("inspect-output", ["runs", "inspect", "run-new", "--include-output"], root, {}, seed);
  run("inspect-missing", ["runs", "inspect", "not-found"], root, {});
  run("cache-clear-blank", ["cache", "clear", "--repo", "  "], root, {});
  const githubRepo = join(root, "github-repo");
  mkdirSync(githubRepo);
  const initialized = Bun.spawnSync({ cmd: ["/usr/bin/git", "init", "-q", githubRepo], env: { PATH: "/usr/bin:/bin", HOME: join(root, "home-unused"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  if (initialized.exitCode !== 0) throw new Error(initialized.stderr.toString());
  const remote = Bun.spawnSync({ cmd: ["/usr/bin/git", "-C", githubRepo, "config", "remote.origin.url", "https://github.com/O/R.git"], env: { PATH: "/usr/bin:/bin", HOME: join(root, "home-unused"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  if (remote.exitCode !== 0) throw new Error(remote.stderr.toString());
  run("cache-clear-scope", ["cache", "clear", "--repo", "."], githubRepo, {}, seed);
  run("cache-clear-unmatched", ["cache", "clear", "--repo", "unmatched-nonexistent"], root, {}, seed);
  run("cache-clear", ["cache", "clear"], root, {}, seed);
  run("prune-preview", ["prune", "--dry-run"], root, {});
  run("prune-apply", ["prune"], root, {});
  run("db-preview", ["prune", "--database", "--dry-run"], root, {}, seed);
  run("db-apply", ["prune", "--database"], root, {}, seed);
  run("invalid-compact-mode", ["prune", "--compact"], root, {});
  run("invalid-compact-confirm", ["prune", "--database", "--compact"], root, {});
  run("invalid-compact-dry-run", ["prune", "--database", "--compact", "--confirm", "--dry-run"], root, {});
  run("compact-idle", ["prune", "--database", "--compact", "--confirm"], root, {}, seed);
  run("compact-busy", ["prune", "--database", "--compact", "--confirm"], root, {}, doctorSeed);
  run("doctor-healthy", ["--config", ghConfig, "doctor"], root, {}, doctorSeed);
  run("doctor-degraded", ["--config", badConfig, "doctor"], root, { DOCTOR_FAKE_DENY: "1" }, doctorSeed);
  // Absolute config paths vary across capture hosts; tests supply their own files.
  for (const value of Object.values(windows) as { args: string[]; stdout: unknown; stderr: string }[]) {
    value.args = value.args.map((arg) => arg.replaceAll(root, "<root>"));
    if (typeof value.stdout === "string") value.stdout = value.stdout.replaceAll(root, "<root>");
    value.stderr = value.stderr.replaceAll(root, "<root>");
  }
  mkdirSync(join(reference, ".."), { recursive: true });
  writeFileSync(reference, `${JSON.stringify(windows, null, 2)}\n`);
} finally { rmSync(root, { recursive: true, force: true }); }
