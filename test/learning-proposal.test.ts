import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLearningContext } from "../src/cli/learning-context.ts";
import {
  applyLocalLearning,
  exactLearningPattern,
  parseLearningProposal,
  proposeLocalLearning,
  readLearningProposal,
} from "../src/cli/learning-proposal.ts";
import { safeRepoKey } from "../src/cli/local.ts";
import { ConfigSchema } from "../src/config.ts";
import { recoverTriage, undoLastTriage } from "../src/feedback/triage.ts";
import { FileMemoryProvider } from "../src/memory/file.ts";
import {
  LearningStore,
  __learningTestHooks,
  assertLearningMutationLock,
  withMutationLock,
} from "../src/memory/learnings.ts";
import { canonicalJson } from "../src/stages/decision-state.ts";
import { StateDb } from "../src/state/db.ts";
import type { Finding } from "../src/types.ts";

const finding: Finding = {
  id: "finding",
  fingerprint: "a".repeat(40),
  source: "correctness",
  kind: "bug",
  severity: "high",
  file: "src/a.ts",
  line: 1,
  title: "title",
  body: "body",
  confidence: 1,
  verdict: "real",
};
const audit = {
  reason: "Guard makes this intentional",
  evidence: "src/a.ts:1 guard, covered by test",
  statement: "Respect the existing explicit guard in this file",
};
function rehash(value: unknown) {
  const { digest: _digest, ...content } = value as Record<string, unknown>;
  return {
    ...content,
    digest: createHash("sha256")
      .update("revu-local-learning-v1\0")
      .update(canonicalJson(content))
      .digest("hex"),
  };
}
async function fixture() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "revu-proposal-")));
  expect(Bun.spawnSync(["git", "init"], { cwd: dir }).exitCode).toBe(0);
  const key = await safeRepoKey(dir);
  const config = ConfigSchema.parse({
    repos: [{ path: dir, learnings: "repo" }],
    memory: { provider: "hindsight" },
    hindsight: { enabled: true },
  });
  const path = join(dir, "state.db");
  const db = await StateDb.open(path);
  const seed = (id = "run", mode: "branch" | "pr" | "scan" = "branch", item = finding, repo = key) => {
    db.startRun({ id, repo, mode, ...(mode === "pr" ? { pr: 1 } : {}) });
    db.appendOutputEvent({
      type: "run.started",
      ts: new Date().toISOString(),
      run_id: id,
      mode,
      repo,
      profile: "standard",
      reason: "fixture",
      plan: {
        chunks: 0,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
    });
    db.appendOutputEvent({ type: "finding.added", ts: new Date().toISOString(), run_id: id, finding: item });
    db.finishRun(id, { status: "completed", findings_n: 1 });
    db.appendOutputEvent({
      type: "run.completed",
      ts: new Date().toISOString(),
      run_id: id,
      status: "completed",
      exit_code: 0,
      stats: { findings_n: 1, chunks_reused: 0 },
    });
  };
  seed();
  const context = await resolveLearningContext({ config, cwd: dir });
  const input = { config, repo: dir, runId: "run", findingId: finding.id, ...audit, state: db };
  return {
    dir,
    key,
    path,
    db,
    seed,
    context,
    input,
    cleanup: async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("stable preview is byte- and directory-read-only, including missing DB and incompatible schema", async () => {
  const f = await fixture();
  f.db.close();
  try {
    const before = await readFile(f.path);
    const metadata = await lstat(f.path, { bigint: true });
    const entries = await readdir(f.dir);
    const db = await StateDb.openReadOnly(f.path);
    const a = await proposeLocalLearning({ ...f.input, state: db });
    const b = await proposeLocalLearning({ ...f.input, state: db });
    expect(a).toEqual(b);
    expect(a.expectedRevision).toBe(0);
    expect(db.listTuiFindings("run")).toEqual([]);
    db.close();
    expect(await readFile(f.path)).toEqual(before);
    const after = await lstat(f.path, { bigint: true });
    for (const key of ["ino", "size", "mtimeNs", "ctimeNs"] as const) expect(after[key]).toBe(metadata[key]);
    expect(await readdir(f.dir)).toEqual(entries);
    await expect(StateDb.openReadOnly(join(f.dir, "absent", "state.db"))).rejects.toThrow();
    expect(await readdir(f.dir)).toEqual(entries);
    const closedPath = join(f.dir, "closed.db");
    new Database(closedPath).close();
    const closed = await readFile(closedPath);
    await expect(StateDb.openReadOnly(closedPath)).rejects.toThrow();
    expect(await readFile(closedPath)).toEqual(closed);
    expect((await readdir(f.dir)).sort()).toEqual([...entries, "closed.db"].sort());
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});

// Isolate fs spies in a child: no shared mock survives an awaited preview or overlaps other tests.
for (const scenario of [
  "transient",
  "persistent",
  "unsafe",
  "size",
  "header",
  "lookalike",
  "wal-once",
  "wal-always",
  "main-once",
  "main-always",
  "missing-main",
  "open-denied",
  "shm-churn",
  "shm-size",
  "shm-missing",
  "shm-unsafe",
  "wal-metadata",
  "unset-temp",
] as const) {
  test(`preview capture retries only concurrent changes: ${scenario}`, async () => {
    const f = await fixture();
    f.db.close();
    try {
      if (scenario === "header") await writeFile(f.path, Buffer.alloc(100));
      if (scenario.startsWith("shm-")) await writeFile(`${f.path}-shm`, Buffer.alloc(32768));
      if (scenario === "wal-metadata") await writeFile(`${f.path}-wal`, "");
      const child = Bun.spawnSync(
        [
          process.execPath,
          "--eval",
          `
          import * as fs from "node:fs/promises";
          import * as os from "node:os";
          import { tmpdir } from "node:os";
          import { spyOn } from "bun:test";
          import { StateDb } from "./src/state/db.ts";
          const [path, scenario] = process.argv.slice(1);
          const lstat = fs.lstat;
          const open = fs.open;
          const sandboxTemp = tmpdir();
          const tempSpy = scenario === "unset-temp" ? spyOn(os, "tmpdir").mockReturnValue(sandboxTemp) : null;
          if (scenario === "unset-temp") delete process.env.TMPDIR;
          /** Observe sandbox preview directories before and after capture to detect retry/failure leaks. */
          const previewDirs = async () => (await fs.readdir(tmpdir())).filter(name => name.startsWith("revu-state-preview-")).sort();
          const directoriesBefore = await previewDirs();
          let sourceOpens = 0;
          const missing = Object.assign(new Error("initial missing database"), { code: "ENOENT" });
          const openSpy = spyOn(fs, "open").mockImplementation(async (file, ...args) => {
            const target = scenario.startsWith("wal-") ? path + "-wal" : path;
            if (file === target) {
              sourceOpens++;
              if (scenario === "open-denied") throw Object.assign(new Error("denied"), { code: "EACCES" });
              if (scenario.endsWith("-always") || (scenario.endsWith("-once") && sourceOpens === 1)) {
                // Delete an inspected WAL for real; main disappearance is injected without removing the fixture.
                if (scenario.startsWith("wal-")) await fs.rm(file);
                else throw Object.assign(new Error("source disappeared"), { code: "ENOENT" });
              }
            }
            return open(file, ...args);
          });
          let inspections = 0;
          const spy = spyOn(fs, "lstat").mockImplementation(async (file, options) => {
            if (file === path) {
              inspections++;
              if (scenario === "missing-main") throw missing;
              if (scenario === "lookalike") throw new Error("state database changed during preview");
              const info = await lstat(file, options);
              if (scenario === "size") info.size = 8n * 1024n * 1024n * 1024n;
              if ((scenario === "transient" && inspections === 2) ||
                  (scenario === "persistent" && inspections % 2 === 0)) info.mtimeNs++;
              return info;
            }
            if (file === path + "-shm" && scenario.startsWith("shm-") && inspections % 2 === 0) {
              if (scenario === "shm-missing") throw Object.assign(new Error("gone"), { code: "ENOENT" });
              const info = await lstat(file, options);
              if (scenario === "shm-unsafe") info.isFile = () => false;
              if (scenario === "shm-size") info.size++;
              if (scenario === "shm-churn") { info.dev++; info.ino++; info.mtimeNs++; info.ctimeNs++; }
              return info;
            }
            if (file === path + "-wal" && scenario === "wal-metadata" && inspections % 2 === 0) {
              const info = await lstat(file, options);
              info.ctimeNs++;
              return info;
            }
            if (file === path + "-wal" && ["unsafe", "size"].includes(scenario)) {
              const info = await lstat(path, options);
              info.size = 1n;
              if (scenario === "unsafe") info.isFile = () => false;
              return info;
            }
            if (file === path + "-wal" &&
                (scenario === "wal-always" || (scenario === "wal-once" && sourceOpens === 0))) {
              await fs.writeFile(file, Buffer.alloc(0));
            }
            return lstat(file, options);
          });
          let error = null;
          let finding = null;
          let originalMissing = false;
          try {
            const db = await StateDb.openReadOnly(path);
            try { finding = db.listOutputEvents("run").find(e => e.event.type === "finding.added")?.event.finding; }
            finally { db.close(); }
          } catch (failure) { error = failure.message; originalMissing = failure === missing; }
          finally { spy.mockRestore(); openSpy.mockRestore(); }
          if (JSON.stringify(await previewDirs()) !== JSON.stringify(directoriesBefore)) throw new Error("preview directory leaked");
          tempSpy?.mockRestore();
          console.log(JSON.stringify({ inspections, error, finding, sourceOpens, originalMissing }));
          `,
          f.path,
          scenario,
        ],
        { cwd: process.cwd(), env: process.env },
      );
      expect(child.exitCode).toBe(0);
      const result = JSON.parse(child.stdout.toString());
      if (
        scenario === "transient" ||
        scenario === "wal-once" ||
        scenario === "main-once" ||
        scenario === "shm-churn" ||
        scenario === "unset-temp"
      ) {
        expect(result.inspections).toBe(
          scenario === "transient" ? 4 : ["shm-churn", "unset-temp"].includes(scenario) ? 2 : 3,
        );
        expect(result.error).toBeNull();
        expect(result.finding).toEqual(finding);
        if (scenario === "wal-once" || scenario === "main-once")
          expect(result.sourceOpens).toBe(scenario === "wal-once" ? 1 : 2);
      } else {
        const expected = {
          persistent: [6, "changed during preview"],
          unsafe: [1, "sidecars"],
          size: [1, "snapshot exceeds"],
          header: [2, "invalid state database"],
          lookalike: [1, "changed during preview"],
          "wal-always": [3, "changed during preview"],
          "main-always": [3, "changed during preview"],
          "missing-main": [1, "initial missing database"],
          "open-denied": [1, "denied"],
          "shm-size": [6, "changed during preview"],
          "shm-missing": [6, "changed during preview"],
          "shm-unsafe": [2, "sidecars"],
          "wal-metadata": [6, "changed during preview"],
        }[scenario];
        expect(result.inspections).toBe(expected[0]);
        expect(result.error).toContain(expected[1]);
        expect(result.finding).toBeNull();
        if (scenario.endsWith("-always")) expect(result.sourceOpens).toBe(3);
        if (scenario === "missing-main") {
          expect(result.sourceOpens).toBe(0);
          expect(result.originalMissing).toBe(true);
        }
        if (scenario === "open-denied") expect(result.sourceOpens).toBe(1);
      }
    } finally {
      await rm(f.dir, { recursive: true, force: true });
    }
  });
}

test("active committed WAL preview and apply work with the writer open without preview source writes", async () => {
  const f = await fixture();
  try {
    // Keep the writer open: its authoritative committed run is still in WAL.
    const snapshot = async () => {
      const names = (await readdir(f.dir)).sort();
      return Promise.all(
        names.map(async (name) => {
          const file = join(f.dir, name);
          const info = await lstat(file, { bigint: true });
          return {
            name,
            ino: info.ino,
            size: info.size,
            mtime: info.mtimeNs,
            ctime: info.ctimeNs,
            bytes: info.isFile() ? await readFile(file) : null,
          };
        }),
      );
    };
    const before = await snapshot();
    expect(before.some((item) => item.name === "state.db-wal" && item.size > 0n)).toBe(true);
    const previousPath = process.env.REVU_STATE_PATH;
    process.env.REVU_STATE_PATH = f.path;
    const { state: _state, ...input } = f.input;
    try {
      const proposal = await proposeLocalLearning(input);
      expect(proposal.finding).toEqual(finding);
      expect(proposal.expectedRevision).toBe(0);
      expect(await snapshot()).toEqual(before);
      const readonly = await StateDb.openReadOnly(f.path);
      try {
        expect(() => readonly.retainOutcome(f.key, finding, "accepted")).toThrow("readonly");
      } finally {
        readonly.close();
      }
      expect(await snapshot()).toEqual(before);
      const applied = await applyLocalLearning({
        config: f.input.config,
        repo: f.dir,
        proposal,
        confirm: proposal.digest,
      });
      expect(applied).toMatchObject({ status: "committed", exitCode: 0, retention: "local-only" });
      expect((await f.context.store.list())[0]?.statement).toBe(audit.statement);
      expect(f.db.rejectedFingerprints(f.key)).toEqual(new Set([finding.fingerprint as string]));
    } finally {
      if (previousPath === undefined) delete process.env.REVU_STATE_PATH;
      else process.env.REVU_STATE_PATH = previousPath;
    }
  } finally {
    await f.cleanup();
  }
});

test("WAL preview excludes spilled uncommitted frames and refreshes committed revisions", async () => {
  const f = await fixture();
  const raw = new Database(f.path);
  const previousPath = process.env.REVU_STATE_PATH;
  process.env.REVU_STATE_PATH = f.path;
  const { state: _state, ...input } = f.input;
  try {
    raw.exec("PRAGMA cache_size = 1; PRAGMA cache_spill = ON; BEGIN IMMEDIATE");
    const walBefore = (await lstat(`${f.path}-wal`)).size;
    raw
      .query(
        "UPDATE run_events SET event_json = json_set(event_json, '$.finding.body', ?) WHERE json_extract(event_json, '$.type') = 'finding.added'",
      )
      .run("uncommitted ".repeat(300_000));
    expect(raw.query("SELECT changes() AS n").get()).toEqual({ n: 1 });
    raw.exec("CREATE TABLE spill (value BLOB); INSERT INTO spill VALUES (zeroblob(4000000))");
    // Prove the pending transaction spilled actual frames, not just a private page cache.
    expect((await lstat(`${f.path}-wal`)).size).toBeGreaterThan(walBefore);
    const wal = await readFile(`${f.path}-wal`);
    const proposal = await proposeLocalLearning(input);
    expect(proposal.finding).toEqual(finding);
    expect(await readFile(`${f.path}-wal`)).toEqual(wal);
    raw.exec("ROLLBACK");
    f.db.retainOutcome(f.key, finding, "accepted");
    f.db.retainOutcome(f.key, finding, "accepted");
    const stale = await applyLocalLearning({ ...input, proposal, confirm: proposal.digest });
    expect(stale).toMatchObject({ status: "conflict", exitCode: 1 });
    expect(await f.context.store.list()).toEqual([]);
    const fresh = await proposeLocalLearning(input);
    expect(fresh.expectedRevision).toBeGreaterThan(proposal.expectedRevision);
    expect(await applyLocalLearning({ ...input, proposal: fresh, confirm: fresh.digest })).toMatchObject({
      status: "committed",
      exitCode: 0,
    });
  } finally {
    raw.close();
    if (previousPath === undefined) delete process.env.REVU_STATE_PATH;
    else process.env.REVU_STATE_PATH = previousPath;
    await f.cleanup();
  }
});

test("preview refuses symlinked source and sidecars plus active rollback journals", async () => {
  const f = await fixture();
  f.db.close();
  try {
    const source = await readFile(f.path);
    const link = join(f.dir, "link.db");
    await symlink(f.path, link);
    await expect(StateDb.openReadOnly(link)).rejects.toThrow();
    await rm(link);
    const target = join(f.dir, "sidecar-target");
    await writeFile(target, "do not touch");
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      await rm(`${f.path}${suffix}`, { force: true });
      await symlink(target, `${f.path}${suffix}`);
      await expect(StateDb.openReadOnly(f.path)).rejects.toThrow("sidecars");
      await rm(`${f.path}${suffix}`);
    }
    await writeFile(`${f.path}-journal`, "active");
    await expect(StateDb.openReadOnly(f.path)).rejects.toThrow("journal");
    expect(await readFile(f.path)).toEqual(source);
    expect(await readFile(target, "utf8")).toBe("do not touch");
    expect(await readFile(`${f.path}-journal`, "utf8")).toBe("active");
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("unknown schema and unsafe schema views refuse read-only preview without mutation", async () => {
  const f = await fixture();
  f.db.close();
  try {
    for (const sql of [
      "PRAGMA user_version = 999",
      "PRAGMA user_version = 32; CREATE VIEW unsafe AS SELECT * FROM runs",
    ]) {
      const raw = new Database(f.path);
      raw.exec(sql);
      raw.close();
      const bytes = await readFile(f.path);
      const entries = await readdir(f.dir);
      await expect(StateDb.openReadOnly(f.path)).rejects.toThrow("unsupported");
      expect(await readFile(f.path)).toEqual(bytes);
      expect(await readdir(f.dir)).toEqual(entries);
    }
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("confirmed apply journals audit and CLI local-only provenance, exact replay survives undo without reapplying", async () => {
  const f = await fixture();
  try {
    const proposal = await proposeLocalLearning(f.input);
    const apply = () => applyLocalLearning({ ...f.input, proposal, confirm: proposal.digest });
    const first = await apply();
    expect(first).toMatchObject({ status: "committed", exitCode: 0, retention: "local-only", replay: false });
    expect(await apply()).toMatchObject({ status: "committed", actionId: first.actionId, replay: true });
    const [learning] = await f.context.store.list();
    expect(learning).toMatchObject({
      kind: "preference",
      scope: "file",
      pattern: finding.file,
      source: { origin: "cli", thread: `cli:${first.actionId}` },
    });
    const journal = f.db.readTriageRequest(`cli:${proposal.digest}`);
    expect(JSON.parse(journal?.request_json ?? "null")).toMatchObject({
      origin: "cli",
      request: {
        reason: audit.reason,
        evidence: audit.evidence,
        learning: { statement: audit.statement },
        retention: "local-only",
      },
    });
    let external = 0;
    const memory = new FileMemoryProvider(f.context.store, f.db);
    memory.retainOutcome = async () => {
      external++;
      throw new Error("external activity forbidden");
    };
    const deps = { db: f.db, repo: f.key, cwd: f.dir, learnings: f.context.store, memory };
    await recoverTriage(deps);
    expect(external).toBe(0);
    expect((await memory.matchLearnings(f.key, [finding.file]))[0]?.statement).toBe(audit.statement);
    expect(f.db.rejectedFingerprints(f.key)).toEqual(new Set([finding.fingerprint as string]));
    expect((await undoLastTriage(deps, { sessionId: `cli:${proposal.digest}` })).status).toBe("committed");
    expect(await apply()).toMatchObject({ status: "committed", phase: "undone", replay: true });
    expect(await f.context.store.list()).toEqual([]);
    expect(f.db.rejectedFingerprints(f.key).size).toBe(0);
    expect(external).toBe(0);
  } finally {
    await f.cleanup();
  }
});

test("crash after CLI prepare recovers through TUI recovery with no external retention; refused claim stays nonzero", async () => {
  const f = await fixture();
  try {
    const proposal = await proposeLocalLearning(f.input);
    const requestId = `cli:${proposal.digest}`;
    const prepared = await withMutationLock(f.context.store.path, async (locked) => {
      const request = {
        requestId,
        sessionId: requestId,
        runId: proposal.runId,
        findingId: proposal.findingId,
        expectedRevision: proposal.expectedRevision,
        author: "local",
        finding,
        outcome: "rejected" as const,
        reason: proposal.reason,
        evidence: proposal.evidence,
        learning: proposal.candidate,
        origin: "cli" as const,
        retention: "local-only" as const,
        learningStorePath: assertLearningMutationLock(locked),
      };
      return f.db.prepareTuiAction({ ...request, request }, locked);
    });
    expect(prepared.status).toBe("pending");
    // Inject a refused claim at the DB seam; the filesystem lock otherwise serializes owners.
    const claim = f.db.claimTuiAction;
    f.db.claimTuiAction = () => undefined;
    try {
      expect(await applyLocalLearning({ ...f.input, proposal, confirm: proposal.digest })).toMatchObject({
        status: "pending",
        exitCode: 1,
        replay: true,
      });
    } finally {
      f.db.claimTuiAction = claim;
    }
    f.db.close();
    const reopened = await StateDb.open(f.path);
    try {
      let external = 0;
      const memory = new FileMemoryProvider(f.context.store, reopened);
      memory.retainOutcome = async () => {
        external++;
        throw new Error("network forbidden");
      };
      const deps = { db: reopened, learnings: f.context.store, memory, repo: f.key, cwd: f.dir };
      expect((await recoverTriage(deps)).status).toBe("committed");
      const result = await applyLocalLearning({
        ...f.input,
        state: reopened,
        proposal,
        confirm: proposal.digest,
      });
      expect(result).toMatchObject({ status: "committed", exitCode: 0, replay: true });
      const raw = (reopened as unknown as { db: Database }).db;
      const journal = () =>
        raw
          .query("SELECT apply_synced, undo_synced, retention_version FROM tui_actions WHERE request_id = ?")
          .get(requestId);
      expect(journal()).toMatchObject({ apply_synced: 1, retention_version: 2 });
      expect(await f.context.store.list()).toHaveLength(1);
      expect((await undoLastTriage(deps, { sessionId: requestId })).status).toBe("committed");
      expect(
        await applyLocalLearning({ ...f.input, state: reopened, proposal, confirm: proposal.digest }),
      ).toMatchObject({
        status: "committed",
        exitCode: 0,
        phase: "undone",
        replay: true,
      });
      expect(journal()).toMatchObject({ undo_synced: 1, retention_version: 2 });
      expect(await f.context.store.list()).toEqual([]);
      expect(reopened.rejectedFingerprints(f.key).size).toBe(0);
      expect(external).toBe(0);
    } finally {
      reopened.close();
    }
  } finally {
    await f.cleanup();
  }
});

test("confirmation, malformed, oversized, identity, scope, repo and unknown version fail closed", async () => {
  const f = await fixture();
  try {
    const proposal = await proposeLocalLearning(f.input);
    await expect(applyLocalLearning({ ...f.input, proposal, confirm: "wrong" })).rejects.toThrow("--confirm");
    for (const changed of [
      { ...proposal, version: 2 },
      { ...proposal, arbitrary: true },
      { ...proposal, candidate: { ...proposal.candidate, pattern: "**" } },
      { ...proposal, finding: { ...finding, body: "altered" } },
      { ...proposal, runId: "other" },
      { ...proposal, findingId: "other" },
      { ...proposal, repo: `${f.dir}/other` },
      { ...proposal, reason: "" },
      { ...proposal, evidence: "x".repeat(8001) },
      { ...proposal, candidate: { ...proposal.candidate, kind: "exception" } },
    ]) {
      const altered = rehash(changed);
      await expect(
        applyLocalLearning({ ...f.input, proposal: altered, confirm: altered.digest }),
      ).rejects.toThrow();
    }
    expect(() => parseLearningProposal({ ...proposal, reason: "x".repeat(70000) })).toThrow();
    const file = join(f.dir, "proposal.json");
    await writeFile(file, JSON.stringify(proposal));
    expect(await readLearningProposal(file)).toEqual(proposal);
    await writeFile(file, "{");
    await expect(readLearningProposal(file)).rejects.toThrow();
    await writeFile(file, "x".repeat(70000));
    await expect(readLearningProposal(file)).rejects.toThrow();
    expect(await f.context.store.list()).toEqual([]);
    expect(f.db.listTuiFindings("run")).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test("wrong membership, PR, scan, question and unsure are refused; metacharacters never widen", async () => {
  const f = await fixture();
  try {
    f.seed("pr", "pr");
    f.seed("scan", "scan");
    f.seed("wrong", "branch", finding, "owner/other");
    f.seed("unsure", "branch", { ...finding, id: "unsure", verdict: "unsure" });
    for (const [runId, findingId] of [
      ["pr", finding.id],
      ["scan", finding.id],
      ["wrong", finding.id],
      ["unsure", "unsure"],
      ["run", "no-such-finding"],
    ])
      await expect(
        proposeLocalLearning({ ...f.input, runId: runId as string, findingId: findingId as string }),
      ).rejects.toThrow();
    f.db.retainOutcome(f.key, finding, "question");
    await expect(proposeLocalLearning(f.input)).rejects.toThrow("dispute");
    for (const path of [
      "src/[id].ts",
      "src/a*.ts",
      "../a.ts",
      "/a.ts",
      "src//a.ts",
      "src/./a.ts",
      "C:/a.ts",
      "src/@x.ts",
    ])
      expect(() => exactLearningPattern(path)).toThrow();
    expect(exactLearningPattern("src/a.ts")).toBe("src/a.ts");
  } finally {
    await f.cleanup();
  }
});

test("operator-bearing saved paths refuse proposals without state, journal or filesystem effects", async () => {
  const f = await fixture();
  try {
    for (const prefix of ["", "src/"]) {
      for (const char of ["|", '"', "$", "^", "*", "?", "[", "]", "{", "}", "(", ")", "!", "+", "@", "\\"]) {
        const file = `${prefix}a${char}b.ts`;
        const runId = `unsafe-${prefix.length}-${char.charCodeAt(0)}`;
        f.seed(runId, "branch", { ...finding, file });
        const before = await readFile(f.path);
        const wal = await readFile(`${f.path}-wal`);
        const entries = await readdir(f.dir);
        await expect(proposeLocalLearning({ ...f.input, runId })).rejects.toThrow("safe literal");
        expect(await readFile(f.path)).toEqual(before);
        expect(await readFile(`${f.path}-wal`)).toEqual(wal);
        expect(await readdir(f.dir)).toEqual(entries);
        expect(f.db.listTuiFindings(runId)).toEqual([]);
        expect(f.db.listPendingTuiActions(f.key)).toEqual([]);
        expect(await f.context.store.list()).toEqual([]);
      }
    }
  } finally {
    await f.cleanup();
  }
});

test("accepted punctuation, spaces and Unicode remain literal in the installed learning matcher", () => {
  // Exercise every printable ASCII punctuation character, at root and nested,
  // against the actual LearningStore/Picomatch options, not a mock or regex approximation.
  const punctuation = Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32)).filter(
    (char) => !/[A-Za-z0-9/]/.test(char),
  );
  const unsupported = new Set(Array.from('\\*?[]{}()!+@|"$^'));
  for (const prefix of ["", "src/"]) {
    for (const char of [...punctuation, "é", "中", "🙂"]) {
      for (const name of [`a${char}b.ts`, `${char}a.ts`, `a${char}.ts`, `${char}a${char}.ts`]) {
        const file = prefix + name;
        if (unsupported.has(char) || file.startsWith("~") || /^[A-Za-z]:/.test(file)) {
          expect(() => exactLearningPattern(file)).toThrow("safe literal");
          continue;
        }
        const pattern = exactLearningPattern(file);
        const learning = {
          id: "L-0001",
          kind: "preference" as const,
          scope: "file" as const,
          pattern,
          statement: audit.statement,
          source: { pr: 0, thread: "fixture", author: "local" },
          hits: 0,
          last_hit: null,
          created: "2026-11-04",
        };
        expect(LearningStore.matchLoaded([learning], [file])).toEqual([learning]);
        for (const other of new Set([
          prefix + name.replaceAll(char, ""),
          `${prefix}axb.ts`,
          "b.ts",
          "src/a.ts",
          "a.ts",
          `other/${file}`,
          `${file}.bak`,
        ])) {
          if (other !== file) expect(LearningStore.matchLoaded([learning], [other])).toEqual([]);
        }
      }
    }
  }
});

test("saved file preference never reaches unrelated filenames or suppresses same-file findings", async () => {
  const f = await fixture();
  try {
    for (const [index, file] of [
      "a.ts",
      "src/a.ts",
      "café space.ts",
      "src/中 space.ts",
      " a.ts",
      "a.ts ",
      "src/ a.ts",
      "src/a.ts ",
    ].entries()) {
      const runId = `literal-${index}`;
      f.seed(runId, "branch", { ...finding, file, fingerprint: String(index + 1).repeat(40) });
      const proposal = await proposeLocalLearning({ ...f.input, runId });
      expect(await applyLocalLearning({ ...f.input, proposal, confirm: proposal.digest })).toMatchObject({
        status: "committed",
        exitCode: 0,
      });
      const saved = (await f.context.store.list()).filter((learning) => learning.pattern === file);
      expect(saved).toHaveLength(1);
      expect(saved[0]?.kind).toBe("preference");
      expect(LearningStore.matchLoaded(saved, [file])).toEqual(saved);
      for (const other of ["b.ts", "src/b.ts", `other/${file}`, `${file}.bak`])
        expect(LearningStore.matchLoaded(saved, [other])).toEqual([]);
      expect(f.db.rejectedFingerprints(f.key).has(String(index + 1).repeat(40))).toBe(true);
      expect(f.db.rejectedFingerprints(f.key).has("f".repeat(40))).toBe(false);
    }
  } finally {
    await f.cleanup();
  }
});

test("saved run and finding IDs retain leading and trailing spaces through confirmed JSON application", async () => {
  const f = await fixture();
  try {
    for (const [index, id] of [" padded", "padded ", " padded "].entries()) {
      const item = { ...finding, id, fingerprint: String(index + 1).repeat(40) };
      f.seed(id, "branch", item);
      const proposal = await proposeLocalLearning({ ...f.input, runId: id, findingId: id });
      const parsed = parseLearningProposal(JSON.parse(JSON.stringify(proposal)));
      expect(parsed.runId).toBe(id);
      expect(parsed.findingId).toBe(id);
      const applied = await applyLocalLearning({ ...f.input, proposal: parsed, confirm: parsed.digest });
      expect(applied).toMatchObject({ status: "committed", exitCode: 0 });
      const request = JSON.parse(f.db.readTriageRequest(`cli:${parsed.digest}`)?.request_json ?? "null");
      expect(request).toMatchObject({
        runId: id,
        findingId: id,
        request: { runId: id, findingId: id, finding: item },
      });
    }
  } finally {
    await f.cleanup();
  }
});

test("stale revisions conflict; different proposal content never reuses request; exact replay after later decision stays durable", async () => {
  const f = await fixture();
  try {
    const proposal = await proposeLocalLearning(f.input);
    f.db.retainOutcome(f.key, finding, "accepted");
    // First insert creates revision zero, then update advances it.
    f.db.retainOutcome(f.key, finding, "accepted");
    const stale = await applyLocalLearning({ ...f.input, proposal, confirm: proposal.digest });
    expect(stale).toMatchObject({ status: "conflict", exitCode: 1 });
    const fresh = await proposeLocalLearning(f.input);
    const first = await applyLocalLearning({ ...f.input, proposal: fresh, confirm: fresh.digest });
    expect(first.exitCode).toBe(0);
    f.db.retainOutcome(f.key, finding, "accepted");
    expect(await applyLocalLearning({ ...f.input, proposal: fresh, confirm: fresh.digest })).toMatchObject({
      status: "committed",
      actionId: first.actionId,
      replay: true,
    });
    expect(f.db.rejectedFingerprints(f.key).size).toBe(0);
    const other = rehash({ ...fresh, reason: "Different reason" });
    expect(await applyLocalLearning({ ...f.input, proposal: other, confirm: other.digest })).toMatchObject({
      status: "conflict",
      exitCode: 1,
    });
    expect(await f.context.store.list()).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
});

test("YAML persistence failure reports failure; recovery cleans without external retention or duplicate learning", async () => {
  const f = await fixture();
  try {
    const proposal = await proposeLocalLearning(f.input);
    __learningTestHooks.beforeRename = () => {
      throw new Error("injected persistence failure");
    };
    const failed = await applyLocalLearning({ ...f.input, proposal, confirm: proposal.digest });
    expect(failed).toMatchObject({ status: "failed", exitCode: 1 });
    __learningTestHooks.beforeRename = undefined;
    expect(await applyLocalLearning({ ...f.input, proposal, confirm: proposal.digest })).toMatchObject({
      status: "failed",
      exitCode: 1,
      replay: true,
    });
    expect(await f.context.store.list()).toEqual([]);
    expect(f.db.rejectedFingerprints(f.key).size).toBe(0);
  } finally {
    __learningTestHooks.beforeRename = undefined;
    await f.cleanup();
  }
});

test("actual CLI help and errors emit JSON; propose/apply round trip with a live WAL writer", async () => {
  const f = await fixture();
  const configFile = join(f.dir, "config.toml");
  await writeFile(configFile, `[[repos]]\npath = ${JSON.stringify(f.dir)}\nlearnings = "repo"\n`);
  // A configured external provider must not be contacted by either command.
  let network = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      network++;
      return new Response("forbidden", { status: 500 });
    },
  });
  await writeFile(
    configFile,
    `[[repos]]\npath = ${JSON.stringify(f.dir)}\nlearnings = "repo"\n[memory]\nprovider = "hindsight"\n[hindsight]\nenabled = true\nurl = "http://127.0.0.1:${server.port}"\n`,
  );
  const cli = async (...args: string[]) => {
    const child = Bun.spawn(
      [process.execPath, "src/cli/index.ts", "--config", configFile, "learnings", ...args],
      {
        cwd: process.cwd(),
        env: { ...process.env, REVU_STATE_PATH: f.path },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      code: await child.exited,
      out: await new Response(child.stdout).text(),
      err: await new Response(child.stderr).text(),
    };
  };
  try {
    const help = await cli("propose", "--help");
    expect(help.code).toBe(0);
    expect(help.out).toContain("--evidence");
    const error = await cli("propose", "run", "finding", "--json");
    expect(error.code).toBe(1);
    expect(JSON.parse(error.out)).toMatchObject({ version: 1, status: "failed", exitCode: 1 });
    const preview = await cli(
      "propose",
      "run",
      "finding",
      "--repo",
      f.dir,
      "--reason",
      audit.reason,
      "--evidence",
      audit.evidence,
      "--statement",
      audit.statement,
      "--json",
    );
    expect(preview.code).toBe(0);
    const proposal = JSON.parse(preview.out);
    expect(proposal.finding).toEqual(finding);
    const file = join(f.dir, "receipt.json");
    await writeFile(file, preview.out);
    const refused = await cli("apply", file, "--repo", f.dir, "--confirm", "wrong", "--json");
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.out).status).toBe("failed");
    const applied = await cli("apply", file, "--repo", f.dir, "--confirm", proposal.digest, "--json");
    expect(applied.code).toBe(0);
    expect(JSON.parse(applied.out)).toMatchObject({ status: "committed", retention: "local-only" });
    expect(f.db.rejectedFingerprints(f.key)).toEqual(new Set([finding.fingerprint as string]));
    expect((await f.context.store.list())[0]?.statement).toBe(audit.statement);
    expect(network).toBe(0);
  } finally {
    server.stop(true);
    await f.cleanup();
  }
});
