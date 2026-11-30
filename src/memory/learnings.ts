import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import picomatch from "picomatch";
import { parse, stringify } from "yaml";
import type { RepoConfig } from "../config.ts";
import type { Learning } from "../types.ts";

export interface LearningLoadResult {
  learnings: Learning[];
  diagnostics: string[];
}
export type AddLearningInput = Omit<Learning, "id" | "hits" | "last_hit" | "created">;
export interface StrictLearningSnapshot {
  text: string | undefined;
  learnings: Learning[];
}
export async function readStrictLearningSnapshot(path: string): Promise<StrictLearningSnapshot> {
  let text: string | undefined;
  try {
    text = await readYamlBounded(path);
  } catch (error) {
    if (isCode(error, "ENOENT")) return { text: undefined, learnings: [] };
    throw error;
  }
  return { text, learnings: parseStrictLearningText(text) };
}
export const LEARNING_STORE_MAX_BYTES = 1_000_000;

export function assertLearningTextBounded(text: string): void {
  if (Buffer.byteLength(text, "utf8") > LEARNING_STORE_MAX_BYTES)
    throw new Error("learnings file exceeds 1 MiB");
}
export function parseStrictLearningText(text: string): Learning[] {
  assertLearningTextBounded(text);
  const payload = parse(text) ?? [];
  if (!Array.isArray(payload)) throw new Error("top-level YAML must be a list");
  const learnings = payload.map((item, index) => {
    const value = validateLearning(item);
    if (typeof value === "string") throw new Error(`entry ${index}: ${value}`);
    return value;
  });
  const ids = new Set<string>();
  for (const learning of learnings) {
    if (ids.has(learning.id)) throw new Error("duplicate learning id");
    ids.add(learning.id);
  }
  return learnings;
}
export type LearningMutationIntent = Readonly<{ learning: Learning; recordHash: string }>;
export type LearningEnsureResult = "written" | "present" | "conflict";
export type LearningRemoveResult = "removed" | "absent" | "changed";
const learningMutationLock = Symbol("LearningMutationLock");
type LockState = { path: string; active: boolean };
export interface LearningMutationLock {
  readonly [learningMutationLock]: LockState;
}
const maxStatement = 300;
const lockWaitMs = 500;
const lockRetryMs = 10;
export const __learningTestHooks: {
  now: () => number;
  random: () => string;
  beforeRename: (() => void | Promise<void>) | undefined;
  fsync: ((path: string) => void | Promise<void>) | undefined;
} = {
  now: () => Date.now(),
  random: () => randomUUID(),
  beforeRename: undefined,
  fsync: undefined,
};

export class LearningStore {
  readonly path: string;
  constructor(path: string) {
    this.path = resolve(path);
  }
  static forRepo(
    mode: RepoConfig["learnings"],
    repoKey: string,
    repoRoot: string,
    configHome = defaultConfigHome(),
  ): LearningStore {
    const root = resolve(repoRoot);
    if (mode === "repo") return new LearningStore(join(root, ".revu", "learnings.yaml"));
    return new LearningStore(
      join(resolve(configHome), "revu", "learnings", `${encodeRepoKey(repoKey)}.yaml`),
    );
  }
  async load(): Promise<LearningLoadResult> {
    let payload: unknown;
    try {
      payload = parse(await readYamlBounded(this.path)) ?? [];
    } catch (error) {
      if (isCode(error, "ENOENT")) return { learnings: [], diagnostics: [] };
      return { learnings: [], diagnostics: [bound(`failed to read learnings: ${message(error)}`)] };
    }
    if (!Array.isArray(payload)) return { learnings: [], diagnostics: ["top-level YAML must be a list"] };
    const diagnostics: string[] = [];
    const learnings: Learning[] = [];
    payload.forEach((item, index) => {
      const parsed = validateLearning(item);
      if (typeof parsed === "string") {
        if (diagnostics.length < 20) diagnostics.push(`entry ${index}: ${parsed}`);
      } else learnings.push(parsed);
    });
    return { learnings: sortLearnings(learnings), diagnostics };
  }
  async list(): Promise<Learning[]> {
    return (await this.load()).learnings;
  }
  static matchLoaded(learnings: Learning[], files: string[], ruleId?: string): Learning[] {
    const found = new Map<string, Learning>();
    for (const file of files) {
      const normalized = normalizeFile(file);
      if (!normalized) continue;
      for (const learning of learnings) {
        if (
          (ruleId === undefined ||
            !learning.rule_id ||
            learning.rule_id === ruleId ||
            learning.aliases?.includes(ruleId)) &&
          picomatch.isMatch(normalized, learning.pattern, { dot: true })
        )
          found.set(learning.id, learning);
      }
    }
    return sortLearnings([...found.values()]);
  }
  async matchMany(files: string[], ruleId?: string): Promise<Learning[]> {
    return LearningStore.matchLoaded(await this.list(), files, ruleId);
  }
  async addLearning(input: AddLearningInput): Promise<Learning> {
    validateInput(input);
    return withFilesystemLock(this.path, async () => {
      const existing = await this.loadForMutation();
      const duplicate = existing.find((learning) => learning.source.thread === input.source.thread);
      if (duplicate) return duplicate;
      const learning = {
        ...input,
        id: nextId(existing),
        statement: sanitize(input.statement),
        hits: 0,
        last_hit: null,
        created: new Date().toISOString(),
      };
      await this.writeAll(sortLearnings([...existing, learning]));
      return learning;
    });
  }
  async remove(id: string): Promise<void> {
    validateId(id);
    await withFilesystemLock(this.path, async () => {
      const existing = await this.loadForMutation();
      const next = existing.filter((learning) => learning.id !== id);
      if (next.length !== existing.length) await this.writeAll(next);
    });
  }
  async removeIfUnchanged(
    id: string,
    expectedSourceThread: string,
    expectedRecordHash: string,
    stillOwns?: () => boolean | Promise<boolean>,
  ): Promise<boolean> {
    validateId(id);
    return withFilesystemLock(this.path, async () => {
      const existing = await this.loadForMutation();
      const learning = existing.find((item) => item.id === id);
      if (
        !learning ||
        learning.source.thread !== expectedSourceThread ||
        learningRecordHash(learning) !== expectedRecordHash
      )
        return false;
      if (!(stillOwns ? await stillOwns() : true)) return false;
      await this.writeAll(existing.filter((item) => item !== learning));
      return true;
    });
  }
  async updateIfUnchanged(
    id: string,
    expectedRecordHash: string,
    editableFields: Partial<Pick<Learning, "statement" | "scope" | "pattern" | "rule_id" | "aliases">>,
  ): Promise<boolean> {
    validateId(id);
    return withFilesystemLock(this.path, async () => {
      const existing = await this.loadForMutation();
      const index = existing.findIndex((item) => item.id === id);
      const learning = existing[index];
      if (!learning || learningRecordHash(learning) !== expectedRecordHash) return false;
      const updated = { ...learning, ...editableFields };
      validateInput(updated);
      updated.statement = sanitize(updated.statement);
      existing[index] = updated;
      await this.writeAll(existing);
      return true;
    });
  }
  async recordHits(ids: string[]): Promise<void> {
    const counts = new Map<string, number>();
    for (const id of ids) {
      validateId(id);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    if (counts.size === 0) return;
    await withFilesystemLock(this.path, async () => {
      let changed = false;
      const now = new Date().toISOString();
      const next = (await this.loadForMutation()).map((learning) => {
        const count = counts.get(learning.id);
        if (!count) return learning;
        changed = true;
        return { ...learning, hits: learning.hits + count, last_hit: now };
      });
      if (changed) await this.writeAll(next);
    });
  }
  async plan(learning: Learning): Promise<LearningMutationIntent> {
    return withMutationLock(this.path, (locked) => this.planLocked(locked, learning));
  }
  async planLocked(locked: LearningMutationLock, learning: Learning): Promise<LearningMutationIntent> {
    await this.assertLock(locked);
    const canonical = { ...learning, statement: sanitize(learning.statement) };
    const parsed = validateLearning(canonical);
    if (typeof parsed === "string") throw new Error(`invalid learning intent: ${parsed}`);
    return Object.freeze({ learning: parsed, recordHash: learningRecordHash(parsed) });
  }
  async ensure(intent: LearningMutationIntent): Promise<LearningEnsureResult> {
    return withMutationLock(this.path, (locked) => this.ensureLocked(locked, intent));
  }
  async ensureLocked(
    locked: LearningMutationLock,
    intent: LearningMutationIntent,
  ): Promise<LearningEnsureResult> {
    const planned = await this.planLocked(locked, intent.learning);
    if (planned.recordHash !== intent.recordHash) throw new Error("invalid learning intent hash");
    const existing = await this.loadForMutation();
    const matches = matchingIntentRecords(existing, planned.learning);
    if (matches.length === 0) {
      await this.writeAll([...existing, planned.learning]);
      return "written";
    }
    const [match] = matches;
    return matches.length === 1 && match && sameIntentRecord(match, planned) ? "present" : "conflict";
  }
  async removeIntent(intent: LearningMutationIntent): Promise<LearningRemoveResult> {
    return withMutationLock(this.path, (locked) => this.removeIntentLocked(locked, intent));
  }
  async removeIntentLocked(
    locked: LearningMutationLock,
    intent: LearningMutationIntent,
  ): Promise<LearningRemoveResult> {
    const planned = await this.planLocked(locked, intent.learning);
    if (planned.recordHash !== intent.recordHash) throw new Error("invalid learning intent hash");
    const existing = await this.loadForMutation();
    const matches = matchingIntentRecords(existing, planned.learning);
    if (matches.length === 0) return "absent";
    const [match] = matches;
    if (matches.length !== 1 || !match || !sameIntentRecord(match, planned)) return "changed";
    await this.writeAll(existing.filter((learning) => learning !== match));
    return "removed";
  }
  async replaceTextIfUnchangedLocked(
    locked: LearningMutationLock,
    before: string | undefined,
    after: string,
  ): Promise<"written" | "present" | "conflict"> {
    await this.assertLock(locked);
    parseStrictLearningText(after);
    const current = await readFile(this.path, "utf8").catch((error) => {
      if (isCode(error, "ENOENT")) return undefined;
      throw error;
    });
    if (current === after) return "present";
    if (current !== before) return "conflict";
    const loaded = await this.loadForMutation();
    const ids = new Set<string>();
    const threads = new Set<string>();
    for (const learning of loaded) {
      if (ids.has(learning.id) || threads.has(learning.source.thread))
        throw new Error("learning store has duplicate records; mutation refused");
      ids.add(learning.id);
      threads.add(learning.source.thread);
    }
    await atomicWriteText(this.path, after);
    return "written";
  }
  private async assertLock(locked: LearningMutationLock): Promise<void> {
    assertLearningMutationLock(locked, await canonicalLearningPath(this.path));
  }
  private async loadForMutation(): Promise<Learning[]> {
    const loaded = await this.load();
    if (loaded.diagnostics.length > 0)
      throw new Error("learning store has invalid records; mutation refused");
    return loaded.learnings;
  }
  private async writeAll(learnings: Learning[]): Promise<void> {
    const text = stringify(sortLearnings(learnings));
    parseStrictLearningText(text);
    await atomicWriteText(this.path, text);
  }
}

export async function withMutationLock<T>(
  path: string,
  fn: (locked: LearningMutationLock) => Promise<T>,
): Promise<T> {
  const state: LockState = { path: await canonicalLearningPath(path), active: true };
  try {
    return await withFilesystemLock(state.path, () => fn({ [learningMutationLock]: state }));
  } finally {
    state.active = false;
  }
}

export function assertLearningMutationLock(locked: LearningMutationLock, path?: string): string {
  const state = locked?.[learningMutationLock];
  if (!state?.active || (path !== undefined && state.path !== path))
    throw new Error("invalid or released learning mutation lock");
  return state.path;
}

export async function withFilesystemLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const canonical = await canonicalLearningPath(path);
  const lock = `${canonical}.lock.sqlite`;
  await rejectSymlink(lock);
  const attempts = Math.ceil(lockWaitMs / lockRetryMs);
  let db: Database | undefined;
  for (let attempt = 0; attempt <= attempts; attempt++) {
    db = new Database(lock);
    try {
      db.exec("PRAGMA busy_timeout = 0");
      db.exec("BEGIN IMMEDIATE");
      break;
    } catch (error) {
      db.close();
      db = undefined;
      if (!isSqliteBusy(error) || attempt === attempts) throw error;
      await Bun.sleep(lockRetryMs);
    }
  }
  if (!db) throw new Error("learning store lock timeout");
  try {
    return await fn();
  } finally {
    try {
      db.exec("ROLLBACK");
    } finally {
      db.close();
    }
  }
}

export async function atomicWriteText(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(
    dirname(path),
    `.${basenameForTemp(path)}.${process.pid}.${__learningTestHooks.now()}.${__learningTestHooks.random()}.tmp`,
  );
  let renamed = false;
  try {
    await writeFile(tmp, text, { mode: 0o600 });
    await fsync(tmp);
    await __learningTestHooks.beforeRename?.();
    await rename(tmp, path);
    renamed = true;
    await fsync(dirname(path));
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    if (renamed) throw new Error(`learning write outcome uncertain: ${message(error)}`);
    throw error;
  }
}

/** Re-establish directory durability before acknowledging an already renamed write. */
export async function syncWrittenDirectory(path: string): Promise<void> {
  try {
    await fsync(path);
  } catch (error) {
    throw new Error(`learning write outcome uncertain: ${message(error)}`);
  }
}

export function encodeRepoKey(repoKey: string): string {
  if (
    bad(repoKey) ||
    repoKey.includes("..") ||
    repoKey.startsWith("/") ||
    !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repoKey)
  )
    throw new Error("invalid repo key");
  return encodeURIComponent(repoKey).replaceAll("%2F", "~");
}
function validateInput(input: AddLearningInput): void {
  if (!["exception", "rule", "preference"].includes(input.kind)) throw new Error("invalid learning kind");
  if (!["file", "path", "rule", "repo"].includes(input.scope)) throw new Error("invalid learning scope");
  if (input.scope === "repo" && input.pattern !== "**") throw new Error("repo-scope pattern must be **");
  if (["file", "path"].includes(input.scope) && input.pattern === "**")
    throw new Error("file/path scope pattern must be concrete");
  if (input.scope === "rule" && !input.rule_id) throw new Error("rule-scope learning requires rule_id");
  validatePattern(input.pattern);
  if (input.aliases) {
    if (!input.rule_id) throw new Error("aliases require rule_id");
    if (input.aliases.includes(input.rule_id) || new Set(input.aliases).size !== input.aliases.length)
      throw new Error("duplicate rule alias");
    for (const alias of input.aliases) text(alias, "alias", 120);
  }
  if (input.rule_id) text(input.rule_id, "rule_id", 120);
  source(input.source);
  sanitize(input.statement);
}
function validateLearning(value: unknown): Learning | string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "not an object";
  const item = value as Record<string, unknown>;
  try {
    const learning: Learning = {
      id: str(item.id, "id", 40),
      kind: en(item.kind, "kind", ["exception", "rule", "preference"]),
      scope: en(item.scope, "scope", ["file", "path", "rule", "repo"]),
      pattern: str(item.pattern, "pattern", 200),
      ...(typeof item.rule_id === "string" ? { rule_id: str(item.rule_id, "rule_id", 120) } : {}),
      ...(item.aliases === undefined ? {} : { aliases: aliases(item.aliases) }),
      statement: str(item.statement, "statement", maxStatement),
      source: source(item.source),
      hits: num(item.hits, "hits"),
      last_hit: item.last_hit === null ? null : str(item.last_hit, "last_hit", 40),
      created: str(item.created, "created", 40),
    };
    validateId(learning.id);
    validateInput(learning);
    return learning;
  } catch (error) {
    return message(error);
  }
}
function aliases(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error("invalid aliases");
  return value.map((alias) => str(alias, "alias", 120));
}
function validatePattern(pattern: string): void {
  text(pattern, "pattern", 200);
  if (pattern.startsWith("/") || pattern.startsWith("~") || pattern.split(/[\/]/).includes(".."))
    throw new Error("invalid pattern");
  picomatch(pattern);
}
function source(value: unknown): Learning["source"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid source");
  const v = value as Record<string, unknown>;
  const origin = v.origin === undefined ? undefined : en(v.origin, "source.origin", ["tui", "cli"]);
  return {
    pr: num(v.pr, "source.pr"),
    thread: str(v.thread, "source.thread", 120),
    author: str(v.author, "source.author", 120),
    ...(origin ? { origin } : {}),
  };
}

export function learningRecordHash(learning: Learning): string {
  const source = learning.source;
  return createHash("sha256")
    .update(
      JSON.stringify({
        id: learning.id,
        kind: learning.kind,
        scope: learning.scope,
        pattern: learning.pattern,
        rule_id: learning.rule_id ?? null,
        aliases: learning.aliases ?? null,
        statement: learning.statement,
        source: {
          pr: source.pr,
          thread: source.thread,
          author: source.author,
          origin: source.origin ?? null,
        },
        hits: learning.hits,
        last_hit: learning.last_hit,
        created: learning.created,
      }),
    )
    .digest("hex");
}
function sanitize(statement: string): string {
  if (statement.length === 0 || statement.length > 1_000) throw new Error("invalid statement");
  if (statement.includes("<!--") || statement.includes("-->") || statement.includes("```"))
    throw new Error("invalid statement");
  const clean = Array.from(statement, (c) => (bad(c) ? " " : c))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) throw new Error("invalid statement");
  return clean.slice(0, maxStatement);
}
function normalizeFile(file: string): string | undefined {
  if (!file || bad(file) || file.startsWith("/") || file.startsWith("~")) return undefined;
  const parts = file.split(/[\\/]/).filter(Boolean);
  if (parts.includes("..")) return undefined;
  return parts.join("/");
}
function nextId(learnings: Learning[]): string {
  const next = learnings.reduce((n, l) => Math.max(n, Number(l.id.match(/^L-(\d{4})$/)?.[1] ?? 0)), 0) + 1;
  if (next > 9999) throw new Error("learning id space exhausted");
  return `L-${String(next).padStart(4, "0")}`;
}
function sortLearnings(learnings: Learning[]): Learning[] {
  return [...learnings].sort((a, b) => a.id.localeCompare(b.id));
}
function validateId(id: string): void {
  if (!/^L-\d{4}$/.test(id)) throw new Error("invalid learning id");
}
function str(value: unknown, name: string, max: number): string {
  if (typeof value !== "string") throw new Error(`invalid ${name}`);
  text(value, name, max);
  return value;
}
function en<T extends string>(value: unknown, name: string, allowed: readonly T[]): T {
  if (typeof value === "string" && allowed.includes(value as T)) return value as T;
  throw new Error(`invalid ${name}`);
}
function num(value: unknown, name: string): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  throw new Error(`invalid ${name}`);
}
function text(value: string, name: string, max: number): void {
  if (value.length === 0 || value.length > max || bad(value)) throw new Error(`invalid ${name}`);
}
function bad(value: string): boolean {
  return Array.from(value).some((char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
  });
}
function matchingIntentRecords(records: Learning[], intended: Learning): Learning[] {
  return records.filter(
    (record) => record.id === intended.id || record.source.thread === intended.source.thread,
  );
}
function sameIntentRecord(record: Learning, intent: LearningMutationIntent): boolean {
  return (
    record.id === intent.learning.id &&
    record.source.thread === intent.learning.source.thread &&
    learningRecordHash(record) === intent.recordHash
  );
}
export async function canonicalLearningPath(path: string): Promise<string> {
  const requested = resolve(path);
  await mkdir(dirname(requested), { recursive: true, mode: 0o700 });
  const parent = await realpath(dirname(requested));
  const canonical = join(parent, basename(requested));
  await rejectSymlink(canonical);
  return canonical;
}
async function rejectSymlink(path: string): Promise<void> {
  try {
    if ((await lstat(path)).isSymbolicLink()) throw new Error("learning path must not be a symlink");
  } catch (error) {
    if (!isCode(error, "ENOENT")) throw error;
  }
}
function isSqliteBusy(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, errno, name, message } = error as {
    code?: unknown;
    errno?: unknown;
    name?: unknown;
    message?: unknown;
  };
  if (typeof code === "string" && /^SQLITE_(BUSY|LOCKED)(_[A-Z]+)?$/.test(code)) return true;
  const sqliteShape = name === "SQLiteError" || (typeof code === "string" && code.startsWith("SQLITE_"));
  if (sqliteShape && typeof errno === "number" && Number.isInteger(errno) && errno >= 0) {
    const primary = errno & 0xff;
    if (primary === 5 || primary === 6) return true;
  }
  return (
    name === "SQLiteError" && typeof message === "string" && /^SQLITE_(BUSY|LOCKED)(_[A-Z]+)?:/.test(message)
  );
}
async function removeOwnedLock(..._args: unknown[]): Promise<void> {
  // Compatibility seam: SQLite locks are never unlinked.
}
export const __learningTestSeams = { removeOwnedLock };
async function readYamlBounded(path: string): Promise<string> {
  const size = (await stat(path)).size;
  if (size > LEARNING_STORE_MAX_BYTES) throw new Error("learnings file exceeds 1 MiB");
  return readFile(path, "utf8");
}
function basenameForTemp(path: string): string {
  return path.split(/[\\/]/).at(-1) ?? "learnings.yaml";
}
async function fsync(path: string): Promise<void> {
  if (__learningTestHooks.fsync) return __learningTestHooks.fsync(path);
  const h = await open(path, "r");
  try {
    await h.sync();
  } finally {
    await h.close();
  }
}
function defaultConfigHome(): string {
  return process.env.XDG_CONFIG_HOME ?? join(process.env.HOME ?? ".", ".config");
}
function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function bound(value: string): string {
  return value.length > 300 ? `${value.slice(0, 300)}…` : value;
}
