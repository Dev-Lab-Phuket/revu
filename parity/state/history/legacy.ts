// Capture Bun SQLite historical-shape inputs and their logical TypeScript upgrades.
// Run from the project root: bun parity/state/history/legacy.ts
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDb } from "../../../src/state/db.ts";

const root = await mkdtemp(join(tmpdir(), "revu-history-"));
const fixtureDir = new URL("./fixtures/", import.meta.url);
const reference = await readFile("test/state.test.ts", "utf8");
const segments = [...reference.matchAll(/raw\.exec\(`(CREATE TABLE prs \([\s\S]*?PRAGMA user_version = (?:1|2|10|11|13);)`\);/g)];
const shapes = new Map<number,string>();
for (const [, sql] of segments) {
  const version = Number(/PRAGMA user_version = (\d+);/.exec(sql)?.[1]);
  if (!shapes.has(version)) shapes.set(version,sql.split("\n").filter(l=>l.startsWith("CREATE TABLE ")).join("\n"));
}
const v7 = reference.slice(reference.indexOf('test("v7 to v15 migration'), reference.indexOf('"PRAGMA user_version = 7;"'));
shapes.set(7, [...v7.matchAll(/"(CREATE TABLE [^"]+)"/g)].map((m)=>m[1]).join("\n"));
for (const version of [1,2,7,10,11,13]) if (!shapes.get(version)) throw new Error(`Missing TypeScript v${version} test DDL`);
// Later reference tests construct legacy shapes by dropping the applicable
// unversioned late columns/tables. These are source-derived fixtures, not
// rediscovered released databases.
const late = new Map<number,string>([
  [16, "ALTER TABLE runs DROP COLUMN inline_overflow"],
  [17, "ALTER TABLE runs DROP COLUMN tokens_input"],
  [19, "ALTER TABLE findings DROP COLUMN outcome_revision; ALTER TABLE findings DROP COLUMN outcome_action_id; DROP TABLE run_inputs"],
  [20, "DROP TABLE run_inputs"],
  [22, "DROP TABLE chunk_results; ALTER TABLE runs DROP COLUMN chunks_reused"],
  [23, "ALTER TABLE runs DROP COLUMN cache_status; ALTER TABLE runs DROP COLUMN tasks_reused; ALTER TABLE runs DROP COLUMN tasks_total"],
  [24, "ALTER TABLE runs DROP COLUMN prefix_cache_hits; ALTER TABLE runs DROP COLUMN prefix_cache_measured"],
  [25, "DROP INDEX benchmark_snapshots_lookup_idx; ALTER TABLE benchmark_snapshots DROP COLUMN target_base_sha"],
  [26, "ALTER TABLE reviewer_instances DROP COLUMN provenance_json"],
  [27, "ALTER TABLE runs DROP COLUMN successful; ALTER TABLE runs DROP COLUMN failed"],
  [28, "ALTER TABLE prs DROP COLUMN last_reviewed_tree; ALTER TABLE prs DROP COLUMN last_reviewed_profile; ALTER TABLE prs DROP COLUMN last_polled_nothing_reviewed_sha; ALTER TABLE prs DROP COLUMN last_reviewed_base_sha; ALTER TABLE prs DROP COLUMN reviewed_blobs_json; ALTER TABLE findings DROP COLUMN current_blob"],
  [29, "ALTER TABLE runs DROP COLUMN cost_components_json"],
  [30, "DROP TABLE scan_leases; DROP TABLE scan_findings"],
  [31, "ALTER TABLE decisions DROP COLUMN input_tokens; ALTER TABLE decisions DROP COLUMN truncated"],
]);
const iso="2026-01-01T00:00:00.000Z";
const fingerprint="a".repeat(40);
try {
  await mkdir(fixtureDir,{recursive:true});
  const results=[];
  for (const version of [1,2,7,10,11,13,...late.keys(),32]) {
    const path=join(root,`v${version}.db`);
    if (!shapes.has(version)) (await StateDb.open(path)).close();
    const db=new Database(path);
    try {
      db.exec("PRAGMA journal_mode=DELETE");
      const ddl=shapes.get(version) ?? late.get(version);
      if (ddl) db.exec(ddl);
      db.exec(`PRAGMA user_version=${version}`);
      db.run("INSERT INTO prs(repo,number,summary_comment_id,updated_at) VALUES ('owner/repo',1,'summary',?)", [iso]);
      db.run("INSERT INTO findings(fingerprint,repo,pr,file,line,severity,comment_id) VALUES (?,'owner/repo',1,'file.rs',1,'high','comment')", [fingerprint]);
      const updated = db.query("SELECT 1 FROM pragma_table_info('runs') WHERE name='updated_at'").get();
      if (updated) {
        db.run("INSERT INTO runs(id,repo,pr,mode,started_at,finished_at,tokens_est,updated_at) VALUES ('historic','owner/repo',1,'pr',?,?,42,?)", [iso,iso,iso]);
      } else {
        db.run("INSERT INTO runs(id,repo,pr,mode,started_at,finished_at,tokens_est) VALUES ('historic','owner/repo',1,'pr',?,?,42)", [iso,iso]);
      }
      db.exec("VACUUM");
    } finally { db.close(); }
    await writeFile(new URL(`v${version}.db`,fixtureDir),await readFile(path));
    (await StateDb.open(path)).close();
    const upgraded=new Database(path,{readonly:true});
    try {
      results.push({version,
        run:upgraded.query("SELECT id,tokens_est,status,updated_at,cached_input_tokens FROM runs").get(),
        pr:upgraded.query("SELECT repo,number,summary_comment_id,static_pending FROM prs").get(),
        finding:upgraded.query("SELECT fingerprint,comment_id,last_seen_at,outcome_revision FROM findings").get(),
        indexes:upgraded.query<{name:string},[]>("SELECT name FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL ORDER BY name").all().map(r=>r.name),
      });
    } finally {upgraded.close();}
  }
  await writeFile(new URL("./expected.json",import.meta.url),JSON.stringify(results,null,2)+"\n");
} finally { await rm(root,{recursive:true,force:true}); }
