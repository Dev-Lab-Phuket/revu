import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveLearningContext } from "../src/cli/learning-context.ts";
import { safeRepoKey } from "../src/cli/local.ts";
import {
  type MissProposal,
  missDigest,
  proposeMiss,
  serializeMissRecord,
} from "../src/cli/missed-finding.ts";
import { applyMiss, listMisses } from "../src/cli/missed-finding-records.ts";
import { ConfigSchema } from "../src/config.ts";
import { __learningTestHooks, encodeRepoKey, withMutationLock } from "../src/memory/learnings.ts";
import { toOutputStats } from "../src/output/protocol.ts";
import { StateDb } from "../src/state/db.ts";
import type { Finding } from "../src/types.ts";

// Independent fixture following missed-finding.test.ts: real saved events and a file-backed DB.
async function fixture() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "revu-miss-records-")));
  const git = (...args: string[]) => {
    const child = Bun.spawnSync(["git", ...args], { cwd: dir });
    if (child.exitCode) throw new Error(child.stderr.toString());
    return child.stdout.toString().trim();
  };
  git("init");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgSign", "false");
  await writeFile(join(dir, "a.ts"), "export const a = 1;\n");
  git("add", "a.ts");
  git("commit", "-m", "fixture");
  git("remote", "add", "origin", "https://github.com/example/repo.git");
  const commit = git("rev-parse", "HEAD");
  const key = await safeRepoKey(dir);
  const config = ConfigSchema.parse({ repos: [{ path: dir, learnings: "repo" }] });
  const context = await resolveLearningContext({ config, cwd: dir });
  const statePath = join(dir, "state.db");
  const db = await StateDb.open(statePath);
  db.startRun({ id: "run", repo: key, mode: "pr", pr: 5 });
  db.appendOutputEvent({
    type: "run.started",
    ts: new Date().toISOString(),
    run_id: "run",
    mode: "pr",
    repo: key,
    head_sha: commit,
    profile: "standard",
    scope: "full",
    reason: "fixture",
    plan: {
      chunks: 0,
      reviewers: [],
      samples: { correctness: 0, guidelines: 0, security: 0 },
      review_runs: 0,
    },
  });
  db.finishRun("run", { status: "completed", findings_n: 0 });
  db.appendOutputEvent({
    type: "run.completed",
    ts: new Date().toISOString(),
    run_id: "run",
    stats: toOutputStats({ findings_n: 0 }),
    exit_code: 0,
  });
  const fingerprint = "a".repeat(40);
  const finding: Finding & { fingerprint: string } = {
    id: "prior",
    fingerprint,
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "a.ts",
    line: 1,
    title: "prior",
    body: "prior",
    confidence: 1,
    verdict: "real",
  };
  db.recordSuccessfulPost({
    repo: key,
    pr: 5,
    head_sha: commit,
    summary_comment_id: "summary",
    run_id: "run",
    findings: [{ finding, comment_id: "comment", thread_id: "thread" }],
    findings_n: 0,
  });
  const proposal = await proposeMiss({
    config,
    repo: dir,
    state: db,
    runId: "run",
    file: "a.ts",
    line: 1,
    commit,
    source: "human",
    externalRef: "offline",
    title: "Missing guard",
    reason: "Verified guard",
    evidence: "offline test",
    statement: "Check the guard before access",
    distinct: [fingerprint],
  });
  const recordDir = join(dir, "missed-findings", encodeRepoKey(key));
  const input = { config, repo: dir, statePath };
  const pending = new Set<Promise<unknown>>();
  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending.add(promise);
    void promise.then(
      () => pending.delete(promise),
      () => pending.delete(promise),
    );
    return promise;
  };
  const drain = () => Promise.allSettled(pending);
  return {
    dir,
    db,
    statePath,
    context,
    proposal,
    recordDir,
    input,
    track,
    drain,
    apply: (p = proposal, selectedConfig = config) =>
      track(applyMiss({ ...input, config: selectedConfig, proposal: p, confirm: p.digest })),
    list: () => listMisses(input),
    drift: () => db.updateFindingOutcome({ repo: key, pr: 5, fingerprint, outcome: "accepted" }),
    cleanup: async () => {
      // Drain launched applies before closing state or removing paths, including failed assertions.
      await drain();
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
function changed(proposal: MissProposal, title: string, candidate = true): MissProposal {
  const { digest: _digest, candidate: guidance, ...base } = proposal;
  const content = {
    ...base,
    external: { ...base.external, title },
    ...(candidate ? { candidate: guidance } : {}),
  };
  return { ...content, digest: missDigest(content) };
}
async function seed(f: Awaited<ReturnType<typeof fixture>>, count: number) {
  await mkdir(f.recordDir, { recursive: true });
  for (let i = 0; i < count; i++) {
    const proposal = changed(f.proposal, `seed-${i}`, false);
    await writeFile(
      join(f.recordDir, `${proposal.digest}.json`),
      serializeMissRecord(proposal, null, "2000-01-01T00:00:00.000Z"),
    );
  }
}
function tempName(dir: string, digest: string, index: number) {
  return join(dir, `.${digest}.json.1.${index}.00000000-0000-0000-0000-000000000000.tmp`);
}

for (const candidate of [true, false]) {
  test(`list and replay reject inconsistent learning metadata (candidate=${candidate})`, async () => {
    const f = await fixture();
    try {
      const p = changed(f.proposal, "metadata", candidate);
      const applied = await f.apply(p);
      const saved = JSON.parse(await readFile(applied.record, "utf8"));
      saved.learning_id = candidate ? null : "L-0001";
      await writeFile(applied.record, JSON.stringify(saved));
      await expect(f.list()).rejects.toThrow("learning metadata mismatch");
      await expect(f.apply(p)).rejects.toThrow("learning metadata mismatch");
    } finally {
      await f.cleanup();
    }
  });
}

test("durable replay ignores changed saved outcomes, expired state and manually removed guidance", async () => {
  const f = await fixture();
  try {
    const first = await f.apply();
    f.drift();
    expect(await f.apply()).toEqual({ ...first, replay: true });
    await rm(f.context.store.path);
    await rm(f.statePath);
    expect(await f.apply()).toEqual({ ...first, replay: true });
    expect((await f.list()).records).toHaveLength(1);
    await expect(readFile(f.context.store.path)).rejects.toThrow("ENOENT");
    await expect(applyMiss({ ...f.input, proposal: f.proposal, confirm: "wrong" })).rejects.toThrow(
      "--confirm",
    );
  } finally {
    await f.cleanup();
  }
});

test("exact replay validates only its target before unrelated corruption or capacity scans", async () => {
  const f = await fixture();
  try {
    const first = await f.apply();
    const corrupt = join(f.recordDir, `${"b".repeat(64)}.json`);
    await writeFile(corrupt, "{}");
    expect(await f.apply()).toEqual({ ...first, replay: true });
    await expect(f.list()).rejects.toThrow();
    await expect(f.apply(changed(f.proposal, "new-digest"))).rejects.toThrow();
    await rm(corrupt);
    await seed(f, 1000);
    expect(await f.apply()).toEqual({ ...first, replay: true });
    await expect(f.list()).rejects.toThrow("1000 records");
    await expect(f.apply(changed(f.proposal, "new-digest"))).rejects.toThrow("1000 records");
  } finally {
    await f.cleanup();
  }
}, 20_000);

for (const lock of ["record", "learning"] as const) {
  test(`new apply refreshes detached state after waiting for the ${lock} lock`, async () => {
    const f = await fixture();
    const detached = await StateDb.openReadOnly(f.statePath);
    let blocked!: () => void;
    const waiting = new Promise<void>((resolve) => {
      blocked = resolve;
    });
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sleep = spyOn(Bun, "sleep").mockImplementation(async () => {
      blocked();
      await barrier;
    });
    let released = false;
    let opens = 0;
    const open = StateDb.openReadOnly.bind(StateDb);
    const snapshot = spyOn(StateDb, "openReadOnly").mockImplementation(async (path) => {
      expect(released).toBe(true);
      opens++;
      return open(path);
    });
    try {
      await mkdir(f.recordDir, { recursive: true });
      const key =
        lock === "learning"
          ? f.context.store.path
          : join(dirname(f.recordDir), `${encodeRepoKey(f.proposal.repoKey)}.records`);
      let pending!: Promise<unknown>;
      await withMutationLock(key, async () => {
        let settled = false;
        pending = f.track(
          applyMiss({
            ...f.input,
            state: detached,
            proposal: f.proposal,
            confirm: f.proposal.digest,
          }),
        );
        void pending.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        await waiting;
        expect(settled).toBe(false);
        expect(opens).toBe(0);
        f.drift();
        released = true;
        release();
      });
      await expect(pending).rejects.toThrow("saved miss identity changed");
      expect(opens).toBe(1);
      expect(await readdir(f.recordDir)).toEqual([]);
      expect(await f.context.store.list()).toEqual([]);
      await expect(readFile(f.context.store.path)).rejects.toThrow("ENOENT");
    } finally {
      release();
      sleep.mockRestore();
      snapshot.mockRestore();
      await f.drain();
      detached.close();
      await f.cleanup();
    }
  });
}

test("1000 records permit exact replay but refuse candidate and record-only writes before learning mutation", async () => {
  const f = await fixture();
  try {
    const initial = changed(f.proposal, "initial", false);
    const first = await f.apply(initial);
    await seed(f, 999);
    expect((await f.list()).records).toHaveLength(1000);
    expect(await f.apply(initial)).toEqual({ ...first, replay: true });
    for (const candidate of [true, false])
      await expect(f.apply(changed(f.proposal, `overflow-${candidate}`, candidate))).rejects.toThrow(
        "1000 records",
      );
    expect((await f.list()).records).toHaveLength(1000);
    await expect(readFile(f.context.store.path)).rejects.toThrow("ENOENT");
    expect((await readdir(dirname(f.recordDir))).some((name) => name.endsWith(".records.lock.sqlite"))).toBe(
      true,
    );
    expect((await readdir(f.recordDir)).every((name) => name.endsWith(".json"))).toBe(true);
  } finally {
    await f.cleanup();
  }
}, 20_000);

test("different learning config stores share record capacity admission near the cap", async () => {
  const f = await fixture();
  try {
    await seed(f, 999);
    const otherConfig = ConfigSchema.parse({ repos: [{ path: f.dir, learnings: "user" }] });
    const other = await resolveLearningContext({ config: otherConfig, cwd: f.dir });
    expect(other.store.path).not.toBe(f.context.store.path);
    const p = changed(f.proposal, "other-store");
    const results = await Promise.allSettled([f.apply(), f.apply(p, otherConfig)]);
    const admitted = results.filter((r) => r.status === "fulfilled");
    expect(admitted).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected");
    const error: unknown = rejected?.status === "rejected" ? rejected.reason : undefined;
    // The bounded admission wait can expire while the winner scans/fsyncs under load.
    const contention =
      error instanceof Error &&
      error.name === "SQLiteError" &&
      "code" in error &&
      /^SQLITE_(BUSY|LOCKED)(_[A-Z]+)?$/.test(String(error.code));
    const capacity =
      error instanceof Error && error.message.startsWith("miss record capacity exceeds 1000 records");
    expect(contention || capacity).toBe(true);
    const records = (await f.list()).records;
    expect(records).toHaveLength(1000);
    expect(await readdir(f.recordDir)).toHaveLength(1000);
    const newRecords = records.filter((r) => [f.proposal.digest, p.digest].includes(r.proposal.digest));
    expect(newRecords.map((r) => r.proposal.digest)).toEqual(admitted.map((r) => r.value.digest));
    const learnings = [...(await f.context.store.list()), ...(await other.store.list())];
    expect(learnings).toHaveLength(1);
    expect(learnings[0]?.source.thread).toBe(`miss:${admitted[0]?.value.digest}`);
  } finally {
    await f.cleanup();
  }
}, 20_000);

test("strict admission rejects unknown entries and symlink temps, while known regular temps count toward headroom", async () => {
  const f = await fixture();
  try {
    await mkdir(f.recordDir, { recursive: true });
    const unknown = join(f.recordDir, ".unknown.tmp");
    await writeFile(unknown, "partial");
    await expect(f.list()).rejects.toThrow("unsafe miss record entry");
    await expect(f.apply()).rejects.toThrow("unsafe miss record entry");
    await rm(unknown);
    const temp = tempName(f.recordDir, f.proposal.digest, 0);
    await symlink(join(f.dir, "a.ts"), temp);
    await expect(f.list()).rejects.toThrow("unsafe miss record entry");
    await expect(f.apply()).rejects.toThrow("unsafe miss record entry");
    await rm(temp);
    for (let i = 0; i < 2000; i++) await writeFile(tempName(f.recordDir, f.proposal.digest, i), "partial");
    expect((await f.list()).records).toEqual([]);
    await expect(f.apply()).rejects.toThrow("2000 total entries");
    await expect(readFile(f.context.store.path)).rejects.toThrow("ENOENT");
    await rm(tempName(f.recordDir, f.proposal.digest, 1999));
    await expect(f.apply()).rejects.toThrow("2000 total entries");
    await rm(tempName(f.recordDir, f.proposal.digest, 1998));
    await f.apply();
    expect((await f.list()).records).toHaveLength(1);
    expect(await readdir(f.recordDir)).toHaveLength(1999);
    await expect(f.apply(changed(f.proposal, "no-headroom", false))).rejects.toThrow("2000 total entries");
  } finally {
    await f.cleanup();
  }
}, 20_000);

test("durable pending reservation survives before/after guidance and retries at combined capacity", async () => {
  const f = await fixture();
  const fsync = __learningTestHooks.fsync;
  try {
    let recordSyncs = 0;
    __learningTestHooks.fsync = (path) => {
      if (path === f.recordDir && ++recordSyncs === 1) throw new Error("reservation sync failed");
    };
    await expect(f.apply()).rejects.toThrow("learning write outcome uncertain");
    expect(await f.context.store.list()).toEqual([]);
    let listed = await f.list();
    expect(listed.records).toHaveLength(0);
    expect(listed.pending.map((entry) => entry.proposal.digest)).toEqual([f.proposal.digest]);
    await seed(f, 999);
    await expect(f.apply(changed(f.proposal, "overflow"))).rejects.toThrow("1000 records");
    __learningTestHooks.fsync = fsync;
    const first = await f.apply();
    expect(first.replay).toBe(false);
    listed = await f.list();
    expect(listed.records).toHaveLength(1000);
    expect(listed.pending).toHaveLength(0);
    expect(await f.context.store.list()).toHaveLength(1);
    expect(await f.apply()).toEqual({ ...first, replay: true });
  } finally {
    __learningTestHooks.fsync = fsync;
    await f.cleanup();
  }
}, 20_000);

test("failed final rename leaves installed guidance and pending slot for exact adoption", async () => {
  const f = await fixture();
  const rename = __learningTestHooks.beforeRename;
  try {
    let renames = 0;
    __learningTestHooks.beforeRename = () => {
      if (++renames === 3) throw new Error("final rename failed");
    };
    await expect(f.apply()).rejects.toThrow("final rename failed");
    expect(await f.context.store.list()).toHaveLength(1);
    expect((await f.list()).pending).toHaveLength(1);
    __learningTestHooks.beforeRename = rename;
    await seed(f, 999);
    const adopted = await f.apply();
    expect(adopted.learning_id).toBe("L-0001");
    expect(await f.context.store.list()).toHaveLength(1);
    expect((await f.list()).records).toHaveLength(1000);
  } finally {
    __learningTestHooks.beforeRename = rename;
    await f.cleanup();
  }
}, 20_000);

test("adoption must sync the learning directory before publishing after an uncertain rename", async () => {
  const f = await fixture();
  const fsync = __learningTestHooks.fsync;
  const rename = __learningTestHooks.beforeRename;
  const learningDir = dirname(f.context.store.path);
  try {
    let renames = 0;
    __learningTestHooks.beforeRename = () => {
      renames++;
    };
    __learningTestHooks.fsync = (path) => {
      if (path === learningDir) throw new Error("learning directory sync failed");
    };
    await expect(f.apply()).rejects.toThrow("learning write outcome uncertain");
    expect(renames).toBe(2);
    const installed = await readFile(f.context.store.path, "utf8");
    expect(await f.context.store.list()).toHaveLength(1);
    expect((await f.list()).pending).toHaveLength(1);
    expect((await f.list()).records).toHaveLength(0);

    // Retrying a visible half-apply must fail before final record rename if sync still fails.
    renames = 0;
    await expect(f.apply()).rejects.toThrow(
      "learning write outcome uncertain: learning directory sync failed",
    );
    expect(renames).toBe(0);
    expect((await f.list()).pending).toHaveLength(1);
    expect((await f.list()).records).toHaveLength(0);
    expect(await readFile(f.context.store.path, "utf8")).toBe(installed);

    const events: string[] = [];
    __learningTestHooks.fsync = (path) => {
      if (path === learningDir) events.push("learning-sync");
      if (path === f.recordDir) events.push("record-sync");
    };
    __learningTestHooks.beforeRename = () => {
      events.push("rename");
    };
    const adopted = await f.apply();
    expect(adopted.learning_id).toBe("L-0001");
    expect(events).toEqual(["record-sync", "learning-sync", "rename", "record-sync"]);
    expect(await readFile(f.context.store.path, "utf8")).toBe(installed);
    expect(await f.context.store.list()).toHaveLength(1);
    expect((await f.list()).pending).toHaveLength(0);
    expect((await f.list()).records).toHaveLength(1);

    await rm(f.context.store.path);
    events.length = 0;
    expect((await f.apply()).replay).toBe(true);
    expect(events).toEqual(["record-sync"]);
    await expect(readFile(f.context.store.path)).rejects.toThrow("ENOENT");
  } finally {
    __learningTestHooks.fsync = fsync;
    __learningTestHooks.beforeRename = rename;
    await f.cleanup();
  }
});
test("final and replay directory sync failures remain uncertain without reopening state", async () => {
  const f = await fixture();
  const fsync = __learningTestHooks.fsync;
  try {
    let syncs = 0;
    __learningTestHooks.fsync = (path) => {
      if (path === f.recordDir && ++syncs === 2) throw new Error("final sync failed");
    };
    await expect(f.apply()).rejects.toThrow("learning write outcome uncertain");
    expect((await f.list()).records).toHaveLength(1);
    const open = spyOn(StateDb, "openReadOnly").mockImplementation(async () => {
      throw new Error("must not reopen");
    });
    try {
      __learningTestHooks.fsync = (path) => {
        if (path === f.recordDir) throw new Error("replay sync failed");
      };
      await expect(f.apply()).rejects.toThrow("learning write outcome uncertain: replay sync failed");
      __learningTestHooks.fsync = fsync;
      expect((await f.apply()).replay).toBe(true);
      expect(open).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  } finally {
    __learningTestHooks.fsync = fsync;
    await f.cleanup();
  }
});

test("pending identities fail closed and saturated reservations never evict evidence", async () => {
  const f = await fixture();
  const fsync = __learningTestHooks.fsync;
  try {
    __learningTestHooks.fsync = (path) => {
      if (path === f.recordDir) throw new Error("stop after reservation");
    };
    await expect(f.apply()).rejects.toThrow("uncertain");
    __learningTestHooks.fsync = fsync;
    const path = join(f.recordDir, `${f.proposal.digest}.json`);
    const pending = await readFile(path, "utf8");
    await writeFile(path, JSON.stringify({ ...JSON.parse(pending), applied_at: new Date().toISOString() }));
    await expect(f.list()).rejects.toThrow();
    await expect(f.apply()).rejects.toThrow();
    await writeFile(path, pending);
    for (let i = 0; i < 1999; i++) await writeFile(tempName(f.recordDir, f.proposal.digest, i), "partial");
    await expect(f.apply()).rejects.toThrow("2000 total entries");
    expect(await f.context.store.list()).toEqual([]);
    expect(await readdir(f.recordDir)).toHaveLength(2000);
    await rm(tempName(f.recordDir, f.proposal.digest, 1998));
    expect((await f.apply()).replay).toBe(false);
    expect(await readdir(f.recordDir)).toHaveLength(1999);
  } finally {
    __learningTestHooks.fsync = fsync;
    await f.cleanup();
  }
}, 20_000);

test("legacy unreserved half-apply at full capacity refuses without deleting evidence", async () => {
  const f = await fixture();
  try {
    if (!f.proposal.candidate) throw new Error("missing candidate");
    await f.context.store.addLearning({
      ...f.proposal.candidate,
      source: { pr: 5, thread: `miss:${f.proposal.digest}`, author: "local", origin: "cli" },
    });
    const guidance = await readFile(f.context.store.path);
    await seed(f, 1000);
    await expect(f.apply()).rejects.toThrow("unreserved half-applies require capacity");
    expect(await readdir(f.recordDir)).toHaveLength(1000);
    expect(await readFile(f.context.store.path)).toEqual(guidance);
    expect((await f.list()).pending).toHaveLength(0);
  } finally {
    await f.cleanup();
  }
}, 20_000);
