import { Database } from "bun:sqlite";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { goldenPath, writeGolden } from "../../src/bench/record.ts";
import { parseGolden, type PredictionSnapshot } from "../../src/bench/index.ts";
import { StateDb } from "../../src/state/db.ts";

const workspace = resolve(import.meta.dir, "../..");
const goldenDir = join(workspace, "crates/revu/tests/golden/bench_offline");
const root = await realpath(await mkdtemp(join(tmpdir(), "revu-bench-seed-")));
const repo = join(root, "repo");
const bin = join(root, "bin");
const file = join(root, "state.db");
const config = join(root, "config.toml");
const response = join(import.meta.dir, "threads.json");
const stamp = "2026-01-01T00:00:00.000Z";
const head = "a".repeat(40);
const base = "b".repeat(40);
const slug = "owner/repo";
const pr = 7;
const env = {
  PATH: `${bin}:/usr/bin:/bin`, HOME: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, TMPDIR: root,
  REVU_STATE_PATH: file, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "",
};
const fakeGh = `#!/bin/sh
case "$1:$2" in
  api:graphql) /bin/cat >/dev/null; /bin/cat "$(/usr/bin/dirname "$0")/threads.json" ;;
  *) printf 'unexpected gh command: %s\\n' "$*" >&2; exit 1 ;;
esac
`;
try {
  await mkdir(repo);
  await mkdir(bin);
  await mkdir(goldenDir, { recursive: true });
  await writeFile(config, "");
  await writeFile(join(bin, "gh"), fakeGh, { mode: 0o700 });
  await writeFile(join(import.meta.dir, "fake-gh.sh"), fakeGh);
  const graph = { data: { repository: { pullRequest: {
    headRefOid: head, baseRefOid: base,
    reviewThreads: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [{
        id: "thread", path: "src/original.ts", line: 7, startLine: 6, diffSide: "RIGHT", originalLine: 5,
        isResolved: false, isOutdated: false,
        comments: { nodes: [{ id: "comment", body: "Fixture title\nFixture evidence", isMinimized: false,
          author: { __typename: "User", login: "octo" }, originalCommit: { oid: head } }] },
      }],
    },
  } } } };
  await writeFile(response, `${JSON.stringify(graph, null, 2)}\n`);
  await copyFile(response, join(bin, "threads.json"));
  for (const args of [["init", "-b", "main"], ["remote", "add", "origin", `git@github.com:${slug}.git`]]) {
    const git = Bun.spawnSync(["git", ...args], { cwd: repo, env });
    if (git.exitCode !== 0) throw new Error(git.stderr.toString());
  }
  const state = await StateDb.open(file);
  try {
    const snapshot: PredictionSnapshot = {
      version: 1, run_id: "matching", repo: slug, pr, head_sha: head, tree_sha: head, base_sha: base,
      target_base_sha: base, mode: "pr", scope: "full", captured_at: stamp, complete: true,
      completeness_reasons: [], golden_bytes: null, golden_digest: null,
      predictions: [{ file: "src/moved.ts", line: 12, side: "RIGHT", fingerprint: null,
        title: "Fixture title", body: "Prediction evidence" }],
    };
    for (const [id, status, changes] of [
      ["matching", "completed", {}],
      ["stale", "completed", { head_sha: "c".repeat(40) }],
      ["partial", "partial", {}],
      ["incomplete", "completed", { complete: false, completeness_reasons: ["incomplete review"] }],
      ["bounded", "completed", { pr: 8, predictions: Array.from({ length: 1_000 }, (_, i) => ({
        ...snapshot.predictions[0]!, file: `src/other-${String(i).padStart(3, "0")}.ts`, line: i + 1,
      })) }],
    ] as const) {
      state.startRun({ id, repo: slug, pr: "pr" in changes ? changes.pr : pr, mode: "pr", started_at: stamp });
      state.finishRun(id, { status, finished_at: stamp });
      state.recordBenchmarkSnapshot({ snapshot: { ...snapshot, ...changes, run_id: id,
        predictions: "predictions" in changes ? [...changes.predictions] : snapshot.predictions,
        completeness_reasons: "completeness_reasons" in changes ? [...changes.completeness_reasons] : [],
      } });
    }
  } finally {
    state.close();
  }
  const cli = async (name: string, args: string[], status: number) => {
    const proc = Bun.spawnSync([process.execPath, join(workspace, "src/cli/index.ts"), "--config", config, "bench", ...args], { cwd: repo, env });
    if (proc.exitCode !== status || proc.stderr.length) {
      throw new Error(`${name} exited ${proc.exitCode}: ${proc.stdout.toString()}${proc.stderr.toString()}`);
    }
    const dest = join(goldenDir, name);
    await mkdir(dest, { recursive: true });
    await writeFile(join(dest, "stdout"), proc.stdout.toString().replaceAll(repo, "<repo>"));
    await writeFile(join(dest, "stderr"), proc.stderr);
    await writeFile(join(dest, "status"), `${proc.exitCode}\n`);
  };
  await cli("record", ["record", String(pr)], 0);
  await cli("record-existing", ["record", String(pr)], 1);
  const recorded = goldenPath(repo, slug, pr);
  const yaml = await readFile(recorded, "utf8");
  if (!/^captured_at: .+$/m.test(yaml)) throw new Error("recorded golden lacks its capture timestamp");
  await writeFile(join(goldenDir, "record", "recorded.yaml"), yaml.replace(/^captured_at: .+$/m, "captured_at: <timestamp>"));
  // Use the reference parser for the same projected thread, then add a judged alternate location.
  const entry = {
    thread_id: "thread", comment_id: "comment", file: "src/original.ts", line: 6, end_line: 7,
    alternate_locations: [{ file: "src/moved.ts", line: 12 }], side: "RIGHT", original_line: 5,
    original_commit: head, source: "octo", fingerprint: null, title: "Fixture title",
    body: "Fixture title\nFixture evidence", source_kind: "human", resolved: false, outdated: false,
    minimized: false, verdict: "real",
  };
  const golden = parseGolden({ version: 1, repo: slug, pr, head_sha: head, base_sha: base, captured_at: stamp, complete: true, entries: [entry] });
  await rm(recorded);
  await copyFile(await writeGolden(repo, golden), join(goldenDir, "score.yaml"));
  await copyFile(await writeGolden(repo, { ...golden, pr: 8, entries: Array.from({ length: 101 }, (_, i) => ({
    ...golden.entries[0]!, thread_id: `thread-${i}`,
  })) }), join(goldenDir, "bounded.yaml"));
  await cli("score", ["score", String(pr), "--json"], 0);
  await cli("score-text", ["score", String(pr), "--run", "matching"], 0);
  for (const id of ["stale", "partial", "incomplete"]) {
    await cli(id, ["score", String(pr), "--run", id, "--json"], 1);
  }
  await cli("bounded", ["score", "8"], 1);
  const db = new Database(file);
  try { db.exec("PRAGMA journal_mode = DELETE"); } finally { db.close(); }
  await copyFile(file, join(import.meta.dir, "bench.db"));
} finally {
  await rm(root, { recursive: true, force: true });
}
