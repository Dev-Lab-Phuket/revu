// bun parity/local/local_scan/capture.ts
// Capture stable public CLI diagnostics from the pinned, unchanged TypeScript source.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { reconcileScanIssues, scanIssueMarker } from "../../../src/scan/issues.ts";
import { StateDb, type ScanFindingRow } from "../../../src/state/db.ts";

const workspace = resolve(import.meta.dir, "../../..");
const root = await mkdtemp(join(tmpdir(), "revu-scan-oracle-"));
let calls = 0;
const endpoint = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
  calls++;
  return new Response("scan preflight dispatched unexpectedly", { status: 500 });
} });
try {
  const repo = join(root, "repo");
  const config = join(root, "fixture.toml");
  const state = join(root, "state.db");
  const env = {
    PATH: "/usr/bin:/bin", HOME: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root,
    XDG_DATA_HOME: root, TMPDIR: root, REVU_STATE_PATH: state, LC_ALL: "C", TZ: "UTC",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0",
  };
  await mkdir(repo);
  const setup = await readFile(join(import.meta.dir, "../shared/fixture.sh"), "utf8");
  const init = Bun.spawnSync(["/bin/sh", "-c", setup], { cwd: repo, env });
  if (init.exitCode !== 0) throw new Error(init.stderr.toString());
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repo, env }).stdout.toString().trim();
  const template = await readFile(join(import.meta.dir, "../shared/base.toml"), "utf8");
  await writeFile(config, template.replace("@ENDPOINT@", `http://127.0.0.1:${endpoint.port}/v1`));
  const reader = await StateDb.open(state);
  reader.close();
  const db = new Database(state);
  try {
    const now = new Date().toISOString();
    db.run("INSERT INTO scan_leases VALUES (?, ?, ?, ?, ?)", ["fixture/local-review", "fixture-owner", head, now, now]);
  } finally { db.close(); }
  const destination = process.argv[2];
  const results: Record<string, unknown> = {};
  for (const [name, statePath] of [["lease_contention", state], ["required_state", "invalid-relative-path"]]) {
    const child = Bun.spawn([process.execPath, join(workspace, "src/cli/index.ts"), "--config", config, "scan", "--persist"], {
      cwd: repo, env: { ...env, REVU_STATE_PATH: statePath }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    try {
      const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (child.signalCode || status === 0 || calls !== 0) throw new Error(`unexpected ${name}: status ${status}, model requests ${calls}`);
      results[name] = { status, stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
  }
  const fingerprint = "a".repeat(40);
  const issueFailure = await reconcileScanIssues({
    repo: "fixture/local-review", complete: true,
    active: [{ fingerprint, title: "Fixture finding", severity: "high", current_path: "sample.ts", current_line: 1,
      owner: null, owner_source: "none", body: "Fixture body", issue_number: null } as ScanFindingRow],
    fixed: [], now: "2026-01-01T00:00:00.000Z", guard: () => true,
    state: { updateScanFindingIssue: () => { throw new Error("unexpected link"); } },
    vcs: {
      listIssues: async () => ({ complete: true, issues: [] }),
      createIssue: async (_repo, issue) => {
        if (!issue.body?.includes(scanIssueMarker("fixture/local-review", fingerprint))) throw new Error("missing marker");
        throw new Error("permission denied");
      },
      updateIssue: async () => { throw new Error("unexpected update"); },
    },
  });
  results.issue_create_failure = {
    status: issueFailure.status, failed: issueFailure.errors.length,
    diagnostic: issueFailure.errors.map(({ operation, message }) => `${operation}: ${message}`).join("; "),
  };
  if (destination) await writeFile(resolve(destination), `${JSON.stringify(results, null, 2)}\n`, { flag: "wx" });
  else console.log(JSON.stringify(results, null, 2));
} finally {
  await endpoint.stop(true);
  await rm(root, { recursive: true, force: true });
}
