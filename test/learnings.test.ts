import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import {
  type AddLearningInput,
  LEARNING_STORE_MAX_BYTES,
  type LearningMutationLock,
  LearningStore,
  encodeRepoKey,
  learningRecordHash,
  parseStrictLearningText,
  withMutationLock,
} from "../src/memory/learnings.ts";
import type { Learning } from "../src/types.ts";

function syntheticSqliteError(code?: string, errno?: number) {
  return Object.assign(new Error("database is locked"), { name: "SQLiteError", code, errno });
}

for (const [code, errno] of [
  ["SQLITE_BUSY", 5],
  ["SQLITE_LOCKED", 6],
  ["SQLITE_BUSY_RECOVERY", 261],
  ["SQLITE_BUSY_SNAPSHOT", 517],
  ["SQLITE_BUSY_TIMEOUT", 773],
  ["SQLITE_LOCKED_SHAREDCACHE", 262],
  ["SQLITE_LOCKED_VTAB", 518],
  [undefined, 517],
  ["SQLITE_BUSY_TIMEOUT", undefined],
] as const) {
  test(`mutation lock retries contention ${code}/${errno}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
    const path = join(dir, "l.yaml");
    const error = syntheticSqliteError(code, errno);
    const exec = Database.prototype.exec;
    let attempts = 0;
    let entered = 0;
    const spy = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql) {
      if (sql === "BEGIN IMMEDIATE" && ++attempts === 1) throw error;
      return exec.call(this, sql);
    });
    try {
      expect(await withMutationLock(path, async () => ++entered)).toBe(1);
      expect(attempts).toBe(2);
      expect(entered).toBe(1);
      await withMutationLock(path, async () => {});
    } finally {
      spy.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

for (const [label, error] of [
  ...(
    [
      ["SQLITE_IOERR_LOCK", 3850],
      ["SQLITE_CORRUPT", 11],
      ["SQLITE_CANTOPEN", 14],
      ["SQLITE_NOTADB", 26],
      ["SQLITE_IOERR", 10],
      ["SQLITE_BUSYX", undefined],
      ["SQLITE_LOCKED ", undefined],
      [undefined, -5],
      [undefined, 5.5],
      [undefined, Number.NaN],
    ] as const
  ).map(([code, errno]) => [`${code}/${errno}`, syntheticSqliteError(code, errno)] as const),
  ["plain errno", Object.assign(new Error("x"), { errno: 5 })],
] as const) {
  test(`mutation lock does not retry ${label}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
    const exec = Database.prototype.exec;
    let attempts = 0;
    let entered = 0;
    const spy = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql) {
      if (sql === "BEGIN IMMEDIATE") {
        attempts++;
        throw error;
      }
      return exec.call(this, sql);
    });
    try {
      await expect(withMutationLock(join(dir, "l.yaml"), async () => ++entered)).rejects.toBe(error);
      expect(attempts).toBe(1);
      expect(entered).toBe(0);
    } finally {
      spy.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

for (const [code, errno] of [
  ["SQLITE_BUSY", 5],
  ["SQLITE_BUSY_SNAPSHOT", 517],
] as const) {
  test(`mutation lock bounds retries for ${code}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
    const error = syntheticSqliteError(code, errno);
    const exec = Database.prototype.exec;
    let attempts = 0;
    let entered = 0;
    const spy = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql) {
      if (sql === "BEGIN IMMEDIATE") {
        attempts++;
        throw error;
      }
      return exec.call(this, sql);
    });
    try {
      await expect(withMutationLock(join(dir, "l.yaml"), async () => ++entered)).rejects.toBe(error);
      expect(attempts).toBe(Math.ceil(500 / 10) + 1);
      expect(entered).toBe(0);
    } finally {
      spy.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

const source = { pr: 1, thread: "t1", author: "me" };
function input(overrides: Partial<AddLearningInput> = {}): AddLearningInput {
  return {
    kind: "exception",
    scope: "path",
    pattern: "**/*.ts",
    statement: "Prefer boring code",
    source,
    ...overrides,
  };
}
function record(overrides: Partial<Learning> = {}): Learning {
  return {
    id: "L-0001",
    hits: 0,
    last_hit: null,
    created: "2026-01-01T00:00:00.000Z",
    ...input(),
    ...overrides,
  };
}

test("derives user and repo paths safely", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
  try {
    expect(encodeRepoKey("owner/name")).toBe("owner~name");
    expect(encodeRepoKey("owner.name/re_po")).not.toBe(encodeRepoKey("owner/name.re_po"));
    expect(() => encodeRepoKey("../x/y")).toThrow(/invalid repo key/);
    expect(LearningStore.forRepo("repo", "owner/name", dir).path).toBe(join(dir, ".revu", "learnings.yaml"));
    expect(LearningStore.forRepo("user", "owner/name", dir, join(dir, "cfg")).path).toBe(
      join(dir, "cfg", "revu", "learnings", "owner~name.yaml"),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loads valid records while reporting invalid entries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
  try {
    const store = new LearningStore(join(dir, "l.yaml"));
    await writeFile(store.path, stringify([record({ id: "L-0002" }), { id: "bad" }]));
    const loaded = await store.load();
    expect(loaded.learnings.map((item) => item.id)).toEqual(["L-0002"]);
    expect(loaded.diagnostics[0]).toContain("entry 1");
    await writeFile(store.path, stringify({ nope: true }));
    expect((await store.load()).diagnostics).toEqual(["top-level YAML must be a list"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("matches relative globs, dotfiles, root patterns, and rule ids", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
  try {
    const store = new LearningStore(join(dir, "l.yaml"));
    await writeFile(
      store.path,
      stringify([
        record({ id: "L-0003", pattern: ".github/*" }),
        record({ id: "L-0001", pattern: "README.md" }),
        record({ id: "L-0002", pattern: "README.md", rule_id: "r1" }),
      ]),
    );
    expect((await store.matchMany([".github/workflows.yml"])).map((item) => item.id)).toEqual(["L-0003"]);
    expect((await store.matchMany(["README.md"], "r1")).map((item) => item.id)).toEqual(["L-0001", "L-0002"]);
    expect((await store.matchMany(["README.md"], "r2")).map((item) => item.id)).toEqual(["L-0001"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("round-trips explicit rule aliases and guards stale alias updates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
  try {
    const store = new LearningStore(join(dir, "l.yaml"));
    await writeFile(
      store.path,
      stringify([
        record({ id: "L-0001", rule_id: "yaml:src/**#rule", aliases: ["coderabbit:src/**#rule"] }),
        record({ id: "L-0002", rule_id: "yaml:src/**#other" }),
        record({ id: "L-0003" }),
      ]),
    );
    const loaded = await store.list();
    expect(loaded[0]?.aliases).toEqual(["coderabbit:src/**#rule"]);
    expect(loaded[1]?.aliases).toBeUndefined();
    expect((await store.matchMany(["src/a.ts"], "coderabbit:src/**#rule")).map((item) => item.id)).toEqual([
      "L-0001",
      "L-0003",
    ]);
    expect((await store.matchMany(["src/a.ts"], "yaml:src/**#other")).map((item) => item.id)).toEqual([
      "L-0002",
      "L-0003",
    ]);
    expect((await store.matchMany(["src/a.ts"])).map((item) => item.id)).toEqual([
      "L-0001",
      "L-0002",
      "L-0003",
    ]);
    const first = loaded[0];
    if (!first) throw new Error("missing learning");
    const hash = learningRecordHash(first);
    expect(await store.updateIfUnchanged(first.id, hash, { aliases: ["coderabbit:src/**#renamed"] })).toBe(
      true,
    );
    expect(await store.updateIfUnchanged(first.id, hash, { statement: "stale" })).toBe(false);
    await writeFile(store.path, stringify([{ ...record(), rule_id: "yaml:x", aliases: ["x", "x"] }]));
    expect((await store.load()).diagnostics[0]).toContain("duplicate rule alias");
    await writeFile(store.path, stringify([{ ...record(), aliases: "x" }]));
    expect((await store.load()).diagnostics[0]).toContain("invalid aliases");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("upserts by thread, allocates ids, records counted hits, removes deterministically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
  try {
    const store = new LearningStore(join(dir, "l.yaml"));
    await writeFile(store.path, stringify([record({ id: "L-0002", source: { ...source, thread: "old" } })]));
    const added = await store.addLearning(input());
    expect(added.id).toBe("L-0003");
    expect((await store.addLearning(input({ statement: "changed" }))).id).toBe("L-0003");
    await store.recordHits(["L-0003", "L-0003", "L-9999"]);
    expect((await store.list()).find((item) => item.id === "L-0003")?.hits).toBe(2);
    await store.remove("L-0002");
    expect((await store.list()).map((item) => item.id)).toEqual(["L-0003"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("learning id boundary keeps four-digit contract", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
  try {
    const store = new LearningStore(join(dir, "l.yaml"));
    await writeFile(store.path, stringify([record({ id: "L-9998", source: { ...source, thread: "old" } })]));
    expect((await store.addLearning(input({ source: { ...source, thread: "new" } }))).id).toBe("L-9999");

    const before = await readFile(store.path, "utf8");
    await expect(store.addLearning(input({ source: { ...source, thread: "overflow" } }))).rejects.toThrow(
      "learning id space exhausted",
    );
    expect(await readFile(store.path, "utf8")).toBe(before);
    expect((await store.load()).diagnostics).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent add and hits do not lose updates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
  try {
    const path = join(dir, "l.yaml");
    const a = new LearningStore(path);
    const b = new LearningStore(path);
    await Promise.all([
      a.addLearning(input({ source: { ...source, thread: "a" } })),
      b.addLearning(input({ source: { ...source, thread: "b" } })),
    ]);
    expect((await a.list()).map((item) => item.id)).toEqual(["L-0001", "L-0002"]);
    await Promise.all([a.recordHits(["L-0001"]), b.recordHits(["L-0001", "L-0002"])]);
    expect((await a.list()).map((item) => item.hits)).toEqual([2, 1]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("persistent SQLite lock serializes stores and ignores obsolete lock files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
  try {
    const path = join(dir, "l.yaml");
    const a = new LearningStore(path);
    const b = new LearningStore(path);
    await writeFile(`${path}.lock`, "obsolete");
    await Promise.all([
      a.addLearning(input({ source: { ...source, thread: "a" } })),
      b.addLearning(input({ source: { ...source, thread: "b" } })),
    ]);
    expect((await a.list()).map((learning) => learning.id)).toEqual(["L-0001", "L-0002"]);
    expect(await readFile(`${path}.lock`, "utf8")).toBe("obsolete");
    expect((await readFile(`${path}.lock.sqlite`)).byteLength).toBeGreaterThanOrEqual(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sanitizes statements and rejects broadening inputs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
  try {
    const store = new LearningStore(join(dir, "l.yaml"));
    const added = await store.addLearning(input({ statement: "one\ntwo" }));
    expect(added.statement).toBe("one two");
    await expect(
      store.addLearning(input({ statement: "<!-- nope -->", source: { ...source, thread: "x" } })),
    ).rejects.toThrow(/invalid statement/);
    await expect(
      store.addLearning(input({ scope: "repo", pattern: "src/**", source: { ...source, thread: "y" } })),
    ).rejects.toThrow(/repo-scope/);
    await expect(
      store.addLearning(input({ scope: "rule", source: { ...source, thread: "z" } })),
    ).rejects.toThrow(/rule_id/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("failed write keeps old file and clears temp/lock", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
  try {
    const store = new LearningStore(join(dir, "l.yaml"));
    await writeFile(store.path, stringify([record()]));
    await mkdir(join(dir, "block"));
    const broken = new LearningStore(join(dir, "block"));
    await expect(broken.addLearning(input())).rejects.toThrow();
    expect((await store.list()).map((item) => item.id)).toEqual(["L-0001"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("round-trips TUI provenance and guards reused ids", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
  try {
    const store = new LearningStore(join(dir, "l.yaml"));
    const first = await store.addLearning(
      input({ source: { pr: 0, thread: "tui:a", author: "local", origin: "tui" } }),
    );
    expect((await store.list())[0]?.source).toEqual({
      pr: 0,
      thread: "tui:a",
      author: "local",
      origin: "tui",
    });
    expect(await store.updateIfUnchanged(first.id, learningRecordHash(first), { statement: "Updated" })).toBe(
      true,
    );
    expect(await store.removeIfUnchanged(first.id, "tui:a", learningRecordHash(first))).toBe(false);
    const updated = (await store.list()).at(0);
    if (!updated) throw new Error("missing updated learning");
    await store.remove(updated.id);
    await writeFile(
      store.path,
      stringify([record({ id: first.id, source: { ...source, thread: "replacement" } })]),
    );
    expect(await store.removeIfUnchanged(first.id, "tui:a", learningRecordHash(updated))).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("guards explicit coherent scope and pattern transitions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
  try {
    const store = new LearningStore(join(dir, "l.yaml"));
    const first = await store.addLearning(input({ scope: "file", pattern: "src/a.ts" }));
    expect(
      await store.updateIfUnchanged(first.id, learningRecordHash(first), {
        statement: first.statement,
        scope: "repo",
        pattern: "**",
      }),
    ).toBe(true);
    const repo = (await store.list())[0];
    if (!repo) throw new Error("missing learning");
    expect(repo.source).toEqual(first.source);
    expect(
      await store.updateIfUnchanged(repo.id, learningRecordHash(repo), {
        statement: repo.statement,
        scope: "path",
        pattern: "src/**",
      }),
    ).toBe(true);
    const path = (await store.list())[0];
    if (!path) throw new Error("missing learning");
    await expect(
      store.updateIfUnchanged(path.id, learningRecordHash(path), {
        statement: path.statement,
        scope: "repo",
        pattern: "src/**",
      }),
    ).rejects.toThrow(/repo-scope/);
    await expect(
      store.updateIfUnchanged(path.id, learningRecordHash(path), {
        statement: path.statement,
        scope: "file",
        pattern: "**",
      }),
    ).rejects.toThrow(/concrete/);
    expect((await store.list())[0]).toEqual(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("plans, ensures, and removes exact learning intents", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
  try {
    const store = new LearningStore(join(dir, "l.yaml"));
    const intent = await store.plan(record({ statement: "one\ntwo" }));
    expect(intent.learning.statement).toBe("one two");
    expect(await store.ensure(intent)).toBe("written");
    expect(await store.ensure(intent)).toBe("present");
    await writeFile(store.path, stringify([record({ ...intent.learning, statement: "human edit" })]));
    expect(await store.ensure(intent)).toBe("conflict");
    expect(await store.removeIntent(intent)).toBe("changed");
    await writeFile(store.path, stringify([intent.learning]));
    expect(await store.removeIntent(intent)).toBe("removed");
    expect(await store.removeIntent(intent)).toBe("absent");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("intent collisions and released or foreign locks reject", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
  try {
    const path = join(dir, "l.yaml");
    const store = new LearningStore(path);
    const intent = await store.plan(record());
    await writeFile(path, stringify([intent.learning, record({ id: "L-0002", source: { ...source } })]));
    expect(await store.ensure(intent)).toBe("conflict");
    expect(await store.removeIntent(intent)).toBe("changed");
    let released: LearningMutationLock | undefined;
    await withMutationLock(path, async (locked) => {
      released = locked;
    });
    if (!released) throw new Error("missing lock");
    await expect(store.ensureLocked(released, intent)).rejects.toThrow(/released/);
    const other = new LearningStore(join(dir, "other.yaml"));
    await withMutationLock(path, async (locked) => {
      await expect(other.ensureLocked(locked, intent)).rejects.toThrow(/invalid/);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CAS rejects oversized UTF-8 output and accepts exactly the byte limit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-learn-"));
  try {
    const store = new LearningStore(join(dir, "l.yaml"));
    const before = "[]\n";
    await writeFile(store.path, before);
    const oversized = "😀".repeat(Math.ceil((LEARNING_STORE_MAX_BYTES + 1) / 4));
    expect(() => parseStrictLearningText(oversized)).toThrow("exceeds 1 MiB");
    await withMutationLock(store.path, async (locked) => {
      await expect(store.replaceTextIfUnchangedLocked(locked, before, oversized)).rejects.toThrow(
        "exceeds 1 MiB",
      );
    });
    expect(await readFile(store.path, "utf8")).toBe(before);
    const exact = "#".repeat(LEARNING_STORE_MAX_BYTES);
    expect(parseStrictLearningText(exact)).toEqual([]);
    await withMutationLock(store.path, async (locked) => {
      expect(await store.replaceTextIfUnchangedLocked(locked, before, exact)).toBe("written");
    });
    expect((await readFile(store.path)).byteLength).toBe(LEARNING_STORE_MAX_BYTES);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
