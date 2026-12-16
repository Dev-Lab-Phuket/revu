// Run from the workspace root: bun parity/capture/decisions.ts
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { LayaHttpDecisionClient } from "../../src/runner/decision.ts";
import { LAYA_FILES, deriveLayaModelId, setupLayaBundle } from "../../src/runner/laya-bundle.ts";
import { buildDecisionState, canonicalJson, readDecisionCalibration } from "../../src/stages/decision-state.ts";
import { type DecisionInput, StateDb } from "../../src/state/db.ts";

const root = resolve(import.meta.dir, "..");
const output = join(root, "decisions");
const golden = resolve(root, "../crates/revu/tests/golden/decisions_export");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const at = (day: number) => `2026-01-0${day}T00:00:00.000Z`;
const json = async (path: string, value: unknown) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
};

async function captureProtocol() {
  const messages: unknown[] = [];
  const health = { ok: true, model: " fixture-sidecar " };
  const route = { answers: { gate: { type: "choice", choice: "full", probabilities: { full: 0.75, skip: 0.25 } }, sample: { noul: 0.25 } } };
  const client = new LayaHttpDecisionClient({
    url: "http://127.0.0.1:7781",
    now: () => 0,
    fetch: (async (url: URL, init?: RequestInit) => {
      messages.push({ path: url.pathname, method: init?.method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      return Response.json(url.pathname === "/health" ? health : route);
    }) as typeof fetch,
  });
  const result = await client.decide({ files: ["src/a.ts"] }, {
    gate: { type: "choice", instructions: "Choose treatment.", criteria: { full: "Review", skip: "Skip" } },
    sample: { type: "noul", instructions: "Sample?" },
  });
  if (!result) throw new Error("reference client returned no result");
  await json(join(output, "sidecar.json"), { messages, health, route, result });
}

async function captureBundle(temp: string) {
  const source = join(temp, "source");
  const destination = join(temp, "bundle");
  const artifacts = ["fake onnx\n", "fake external data\n", '{"max_len":2048,"head_max_len":40}\n', "{}\n", '{"test":true}\n'];
  for (const [index, file] of LAYA_FILES.entries()) {
    const path = join(source, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, artifacts[index]!);
  }
  const provenance = { exporter_commit: "abcdef1", revision: "1234567", source_dir: "/fixture/export" };
  const bundle = await setupLayaBundle(source, destination, provenance, async () => {});
  const hashes = artifacts.map(sha256);
  await copyFile(join(destination, "revu-model.json"), join(output, "bundle-manifest.json"));
  await json(join(output, "bundle.json"), { artifacts: Object.fromEntries(LAYA_FILES.map((file, i) => [file, artifacts[i]])), hashes, model_id: bundle.model_id, reversed_model_id: deriveLayaModelId([...hashes].reverse()) });
}

async function captureState(temp: string) {
  const calibration = { model: "fixture-sidecar", question: "gate", options: ["skip", "full"], instructions_version: "v1", temperature: 1.25 };
  const file = { entries: [null, { ...calibration, temperature: 0 }, calibration] };
  await json(join(temp, "decisions/calibration.json"), file);
  const valid = await readDecisionCalibration(temp);
  if (valid.length !== 1) throw new Error("reference calibration capture lost valid entry");
  const instructions = "Review?";
  const criteria = { skip: "No", full: "Yes" };
  const version = "v1";
  const sources = [
    { z: [1e-7, 1e21, -0, 1e-6], "\uE000": "BMP", "😀": "astral", a: { z: 2, a: 1 } },
    ...[3507, 3508, 3509].map((count) => ({ changed_lines: ["a".repeat(count - 6) + "界", "界", "🙂", "x"] })),
    { changed_lines: ["a".repeat(3490) + "界", "界", "🙂", "x", "界".repeat(20)] },
    { changed_lines: ["x".repeat(3600)], hunk_headers: ["界".repeat(1200)], rule_ids: ["keep", "x".repeat(3600)] },
    { fixed: "🙂".repeat(901) },
  ];
  const cases = sources.map((source) => {
    const result = buildDecisionState(source, instructions, version, criteria);
    return { source, result, canonical: result && canonicalJson(result.state), bytes: result && Buffer.byteLength(canonicalJson({ state: result.state, instructions, criteria })) };
  });
  await json(join(output, "state.json"), { instructions, criteria, version, cases, calibration: file, calibration_digest: sha256(canonicalJson(valid)) });
}

async function captureExport(temp: string) {
  const path = join(temp, "state.db");
  const db = await StateDb.open(path);
  const raw = (db as unknown as { db: Database }).db;
  const repo = "owner/repo";
  const digest = "a".repeat(64);
  const sha = "b".repeat(40);
  const seed = (id: string, day: number, subject_key: string, label: string | null, label_source: string | null, extra: Partial<DecisionInput> = {}) => {
    const generated = db.insertDecision({ repo, question: "gate", subject_key, state_digest: digest, state_json: JSON.stringify({ z: id, a: "界" }), model: "fixture", mode: "shadow", created_at: at(day), ...extra });
    db.labelDecision({ id: generated, label, label_source });
    raw.run("UPDATE decisions SET id = ? WHERE id = ?", [id, generated]);
  };
  try {
    seed("before", 1, "before", "full", "teacher");
    seed("at", 2, "at", "light", "model");
    seed("after", 3, "after", "skip", "memo");
    seed("second-sample", 2, "chunk", "true", "verified_samples", { question: "second_sample" });
    seed("verifier", 3, "fingerprint", "false", "verifier", { question: "verify_prefilter" });
    seed("used", 2, "used", "full", "teacher", { used: true });
    seed("derived", 2, "derived", "full", "decision");
    seed("invalid-source", 2, "invalid-source", "full", "verifier");
    seed("invalid-label", 2, "invalid-label", "real", "teacher");
    seed("unresolved", 2, "unresolved", null, null);
    seed("invalid-json", 2, "invalid-json", "full", "teacher");
    raw.run("UPDATE decisions SET state_json = '{' WHERE id = 'invalid-json'");
    seed("tie-old", 2, "tie", "full", "teacher");
    seed("tie-a", 3, "tie", "full", "teacher");
    seed("tie-z", 3, "tie", "skip", "teacher");
    // UTF-16 tie-breaking and locale order are different from binary SQLite order.
    seed("Z-collation", 3, "collation-z", "full", "teacher");
    seed("😀-tie", 3, "unicode-tie", "full", "teacher");
    seed("\uE000-tie", 3, "unicode-tie", "light", "teacher");
    seed("a-collation", 3, "collation-a", "light", "teacher");
    db.startRun({ id: "evidence", repo, pr: 1, mode: "pr" });
    raw.run("UPDATE runs SET started_at = ? WHERE id = 'evidence'", [at(1)]);
    raw.run("INSERT OR IGNORE INTO prs(repo, number, updated_at) VALUES (?, 1, ?)", [repo, at(1)]);
    raw.run("INSERT INTO findings(fingerprint, repo, pr, file, line, severity, outcome, outcome_at, outcome_source) VALUES (?, ?, 1, 'src/human.ts', 1, 'high', 'fixed', ?, 'reply_explicit'), (?, ?, 1, 'src/golden.ts', 1, 'high', 'accepted', ?, 'reply_explicit')", ["c".repeat(40), repo, at(3), "d".repeat(40), repo, at(3)]);
    seed("human", 2, "src/human.ts", null, null, { run_id: "evidence" });
    seed("human-later-teacher", 3, "src/human.ts", "skip", "teacher");
    seed("golden", 2, "src/golden.ts", "skip", "teacher", { run_id: "evidence" });
    seed("golden-later-human", 3, "src/golden.ts", null, null, { run_id: "other" });
    db.startRun({ id: "other", repo, pr: 1, mode: "pr" });
    raw.run("UPDATE runs SET started_at = ? WHERE id = 'other'", [at(1)]);
    const goldenBytes = JSON.stringify({ version: 1, repo, pr: 1, head_sha: sha, base_sha: sha, captured_at: at(1), complete: true, entries: [{ thread_id: "t", comment_id: null, file: "src/golden.ts", line: 1, side: "RIGHT", original_line: null, original_commit: null, source: null, fingerprint: null, title: "t", body: "b", source_kind: "human", resolved: false, outdated: false, minimized: false, verdict: "real" }] });
    db.putBenchmarkSnapshot({ version: 1, run_id: "evidence", repo, pr: 1, head_sha: sha, tree_sha: sha, base_sha: sha, target_base_sha: sha, mode: "pr", scope: "full", captured_at: at(1), complete: true, completeness_reasons: [], predictions: [], golden_bytes: goldenBytes, golden_digest: sha256(goldenBytes) });
    raw.run("UPDATE runs SET updated_at = ?, pid = NULL", [at(1)]);
    raw.run("VACUUM INTO ?", [join(output, "seeded.db")]);
  } finally {
    db.close();
  }
  for (const [name, query, seeded] of [
    ["cutoff", ["--question", "gate", "--since", "2026-01-02"], true],
    ["offset", ["--question", "gate", "--since", "2026-01-01T19:00:00-05:00"], true],
    ["sample", ["--question", "second_sample"], true],
    ["no-results", ["--question", "reply"], true],
    ["invalid-question", ["--question", "unknown"], false],
    ["invalid-date", ["--question", "gate", "--since", "2026-02-30"], false],
    ["invalid-zone", ["--question", "gate", "--since", "2026-01-02T00:00:00"], false],
  ] as const) {
    const args = ["decisions", "export", ...query];
    const caseDir = join(golden, name);
    const home = join(temp, name);
    await mkdir(home);
    const state = join(home, "state.db");
    if (seeded) await copyFile(join(output, "seeded.db"), state);
    const result = Bun.spawnSync([process.execPath, "run", resolve(root, "../src/cli/index.ts"), ...args], {
      cwd: home,
      env: { PATH: "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, REVU_STATE_PATH: state },
    });
    if (result.exitCode !== (seeded ? 0 : 1) || (result.stderr.length === 0) !== seeded) throw new Error(`reference CLI failed ${name}: ${result.stderr.toString()}`);
    await json(join(caseDir, "case.json"), { args, ...(seeded ? { state_fixture: "seeded.db" } : {}) });
    const expected = join(caseDir, "expected");
    await mkdir(expected, { recursive: true });
    await writeFile(join(expected, "stdout"), result.stdout);
    await writeFile(join(expected, "stderr"), result.stderr);
    await writeFile(join(expected, "status"), `${result.exitCode}\n`);
  }
  const captured = await readFile(join(golden, "cutoff/expected/stdout"), "utf8");
  for (const id of ["at", "after", "tie-z", "human", "golden"]) {
    if (!captured.includes(`\\"${id}\\"`)) throw new Error(`missing labeled capture: ${id}`);
  }
}

const temp = await mkdtemp(join(tmpdir(), "revu-decisions-capture-"));
try {
  await mkdir(output, { recursive: true });
  await rm(join(output, "seeded.db"), { force: true });
  await captureProtocol();
  await captureBundle(temp);
  await captureState(temp);
  await captureExport(temp);
} finally {
  await rm(temp, { recursive: true, force: true });
}
