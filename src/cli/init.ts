import { constants } from "node:fs";
import { chmod, link, lstat, mkdir, open, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parse } from "smol-toml";
import { sanitizedChildEnv } from "../child-env.ts";
import { ConfigSchema, defaultConfigPath } from "../config.ts";
import { expandPath } from "../path.ts";

export interface InitDeps {
  home?: string;
  configPath?: string;
  confirm?: (path: string, diff: string) => Promise<boolean> | boolean;
  interactive?: boolean;
  run?: (argv: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  stdout?: (text: string) => void;
}

export interface InitResult {
  ok: boolean;
  created: string[];
  existing: string[];
  refreshed: string[];
  warnings: string[];
}

export interface InitRepoDeps {
  repo: string;
  confirm?: (path: string, diff: string) => Promise<boolean> | boolean;
  interactive?: boolean;
  stdout?: (text: string) => void;
  beforeCreate?: (path: string) => Promise<void> | void;
}

export async function runInitRepo(deps: InitRepoDeps): Promise<InitResult> {
  const root = resolve(expandPath(deps.repo));
  const directory = await lstat(root).catch(absent);
  if (!directory?.isDirectory() || directory.isSymbolicLink()) throw new Error(`unsafe repository: ${root}`);
  const paths = REPO_CONFIG_NAMES.map((name) => join(root, name));
  const path = paths[0];
  if (!path) throw new Error("missing repository config path");
  await assertSafePath(root);
  const rootSnapshots = await snapshots(root);
  const candidates = await snapshotCandidates(paths);
  assertAbsentCandidates(paths, candidates);
  const body =
    "$schema: https://raw.githubusercontent.com/Dev-Lab-Phuket/revu/main/docs/revu.schema.json\nrevu: {}\n";
  const diff = lineDiff(path, null, body);
  deps.stdout?.(diff);
  if (!(deps.interactive ?? process.stdin.isTTY) || !(await deps.confirm?.(path, diff)))
    return { ok: true, created: [], existing: [], refreshed: [], warnings: ["repo init declined"] };
  const created: string[] = [];
  const existing: string[] = [];
  await deps.beforeCreate?.(path);
  await unchanged(rootSnapshots);
  await unchangedCandidates(paths, candidates);
  await writeNew(path, body, created, existing);
  if (existing.length > 0) throw new Error(`repository config already exists: ${path}`);
  return { ok: true, created, existing, refreshed: [], warnings: [] };
}

const DEFAULT_CONFIG = `# Direct is the sole runner. Uncomment and configure an endpoint before reviewing.
[engine]
# default_backend = "direct"

# [engine.direct.endpoints.api]
# transport = "openai-compatible"
# base_url = "https://api.openai.com/v1"
# api_key_env = "OPENAI_API_KEY"
# prompt_cache_key = true
# reasoning_effort = true
# [engine.direct.endpoints.api.model_map]
# "openai/gpt-5.5" = "gpt-5.5"
# "openai/gpt-5.4-mini" = "gpt-5.4-mini"
# "openai/gpt-5.6-luna" = "gpt-5.6-luna"
# [engine.direct.models]
# "openai/**" = "api"

# Optional 9Router gateway alternatives (exact IDs from GET /v1/models; no nine/* prefix).
# [engine.direct.endpoints.ninerouter_api]
# transport = "openai-compatible"
# base_url = "http://localhost:20128/v1"
# api_key_env = "NINEROUTER_KEY"
# billing = "metered"
# [engine.direct.endpoints.ninerouter_api.model_map]
# "gateway/api" = "openai/gpt-5"
# [engine.direct.endpoints.ninerouter_subscription]
# transport = "openai-compatible"
# base_url = "http://localhost:20128/v1"
# api_key_env = "NINEROUTER_KEY"
# billing = "subscription"
# [engine.direct.endpoints.ninerouter_subscription.model_map]
# "gateway/subscription" = "mycodex"
# Add to the SINGLE [engine.direct.models] table above:
# "gateway/api" = "ninerouter_api"
# "gateway/subscription" = "ninerouter_subscription"
# These are examples, not guaranteed inventory: select configured upstreams/combos.
# Set [models] stages to these logical IDs; map EVERY enabled stage.
# Subscription prices are notional, not $0 or an invoice; excluded from spend guards.
# A combo containing paid fallback must be metered; revu cannot inspect upstream billing.

[context]
provider = "git"

[memory]
provider = "file"

# Set CONTEXT7_API_KEY in your environment, never here.
[documentation]
enabled = false
packages = []

[checks]
secrets = true
config_syntax = true
osv_packages = []
`;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

type Snapshot = {
  path: string;
  dev: bigint;
  ino: bigint;
  mode: bigint;
  directory: boolean;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};
type AncestorSnapshot = Snapshot & { directory: true };
type LeafSnapshot = Snapshot & { directory: false };

const REPO_CONFIG_NAMES = [".revu.yaml", ".revu.yml", ".coderabbit.yaml", ".coderabbit.yml"] as const;
type CandidateSnapshot = Snapshot | undefined;

async function snapshotCandidates(paths: string[]): Promise<CandidateSnapshot[]> {
  return Promise.all(paths.map((path) => snapshotCandidate(path).catch(absent)));
}

async function snapshotCandidate(path: string): Promise<Snapshot> {
  const entry = await lstat(path, { bigint: true });
  return {
    path,
    dev: entry.dev,
    ino: entry.ino,
    mode: entry.mode,
    directory: entry.isDirectory(),
    size: entry.size,
    mtimeNs: entry.mtimeNs,
    ctimeNs: entry.ctimeNs,
  };
}

function assertAbsentCandidates(paths: string[], candidates: CandidateSnapshot[]): void {
  for (const [index, candidate] of candidates.entries()) {
    if (!candidate) continue;
    const path = paths[index];
    if (!path) throw new Error("missing repository config path");
    if (path.endsWith(".coderabbit.yaml") || path.endsWith(".coderabbit.yml"))
      throw new Error(`CodeRabbit config already exists: ${path}; run revu rules migrate`);
    throw new Error(`repository config already exists: ${path}`);
  }
}

async function unchangedCandidates(paths: string[], before: CandidateSnapshot[]): Promise<void> {
  const after = await snapshotCandidates(paths);
  assertAbsentCandidates(paths, after);
  for (const [index, candidate] of before.entries()) {
    if (candidate === undefined && after[index] === undefined) continue;
    if (candidate && after[index] && same(candidate, after[index])) continue;
    throw new Error(`repository config changed: ${paths[index]}`);
  }
}

export async function runInit(deps: InitDeps = {}): Promise<InitResult> {
  const home = deps.home ?? process.env.HOME ?? ".";
  const configPath = deps.configPath
    ? expandPath(deps.configPath)
    : defaultConfigPath({ ...process.env, HOME: home });
  const created: string[] = [];
  const existing: string[] = [];
  const refreshed: string[] = [];
  const warnings: string[] = [];
  await secureDir(dirname(configPath));
  await writeNew(configPath, DEFAULT_CONFIG, created, existing);
  ConfigSchema.parse(parse(await readFile(configPath, "utf8")));
  const gh = await (deps.run ?? runCommand)(["gh", "auth", "status"]);
  if (gh.code !== 0)
    warnings.push(`gh auth warning: ${(gh.stderr || gh.stdout || "not authenticated").trim()}`);
  const result = { ok: true, created, existing, refreshed, warnings };
  for (const line of renderInit(result)) deps.stdout?.(line);
  return result;
}

export function renderInit(result: InitResult): string[] {
  return [
    ...result.created.map((path) => `created ${path}`),
    ...result.refreshed.map((path) => `refreshed ${path}`),
    ...result.existing.map((path) => `existing ${path}`),
    ...result.warnings.map((warning) => `warn ${warning}`),
  ];
}

async function secureDir(path: string): Promise<void> {
  const resolved = resolve(path);
  for (const current of lexicalAncestors(resolved)) {
    const entry = await lstat(current).catch(absent);
    if (entry === undefined) await mkdir(current, { mode: DIR_MODE });
    await assertDirectory(current);
  }
  const handle = await open(resolved, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await handle.chmod(DIR_MODE);
  } finally {
    await handle.close();
  }
}

async function assertSafePath(path: string): Promise<void> {
  for (const current of lexicalAncestors(path)) {
    const entry = await lstat(current).catch(absent);
    if (entry === undefined) return;
    await assertDirectory(current);
  }
}

async function snapshots(path: string): Promise<AncestorSnapshot[]> {
  return Promise.all(lexicalAncestors(path).map(snapshotAncestor));
}

function lexicalAncestors(path: string): string[] {
  const paths: string[] = [];
  for (let current = resolve(path); ; current = dirname(current)) {
    paths.push(current);
    if (dirname(current) === current) return paths.reverse();
  }
}

async function snapshotAncestor(path: string): Promise<AncestorSnapshot> {
  const entry = await directoryStat(path);
  return {
    path,
    dev: entry.dev,
    ino: entry.ino,
    mode: entry.mode,
    directory: true,
    size: entry.size,
    mtimeNs: entry.mtimeNs,
    ctimeNs: entry.ctimeNs,
  };
}

async function directoryStat(path: string) {
  const entry = await lstat(path, { bigint: true });
  if (entry.isSymbolicLink() && isSystemAlias(path)) return stat(path, { bigint: true });
  if (entry.isSymbolicLink()) throw new Error(`unsafe symlink: ${path}`);
  if (!entry.isDirectory()) throw new Error(`unsafe engine directory: ${path}`);
  return entry;
}

async function assertDirectory(path: string): Promise<void> {
  if (!(await directoryStat(path)).isDirectory()) throw new Error(`unsafe engine directory: ${path}`);
}

function isSystemAlias(path: string): boolean {
  return process.platform === "darwin" && (path === "/tmp" || path === "/var");
}

function leafSnapshot(
  path: string,
  entry: Pick<Snapshot, "dev" | "ino" | "mode" | "size" | "mtimeNs" | "ctimeNs">,
): LeafSnapshot {
  return { ...entry, path, directory: false };
}

async function snapshotLeaf(path: string): Promise<LeafSnapshot> {
  const entry = await lstat(path, { bigint: true });
  if (entry.isSymbolicLink() || !entry.isFile()) throw new Error(`unsafe engine file: ${path}`);
  return leafSnapshot(path, entry);
}

async function unchanged(before: Snapshot[]): Promise<void> {
  for (const expected of before) {
    const after = expected.directory
      ? await snapshotAncestor(expected.path)
      : await snapshotLeaf(expected.path);
    if (!same(expected, after)) throw new Error(`refresh conflict: ${expected.path} changed`);
  }
}

function same(left: Omit<Snapshot, "path">, right: Omit<Snapshot, "path">): boolean {
  if (
    left.dev !== right.dev ||
    left.ino !== right.ino ||
    left.mode !== right.mode ||
    left.directory !== right.directory
  )
    return false;
  return (
    left.directory ||
    (left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs)
  );
}

function absent(error: unknown): undefined {
  if ((error as { code?: string }).code === "ENOENT") return undefined;
  throw error;
}

function lineDiff(path: string, before: string | null, after: string): string {
  const oldLines = before === null ? [] : before.split("\n");
  const newLines = after.split("\n");
  return [
    `--- ${path}`,
    `+++ ${path}`,
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
  ].join("\n");
}

async function writeNew(path: string, body: string, created: string[], existing: string[]): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  let wroteTmp = false;
  try {
    await writeFile(tmp, body, { flag: "wx", mode: FILE_MODE });
    wroteTmp = true;
    await link(tmp, path);
    await chmod(path, FILE_MODE);
    created.push(path);
  } catch (error) {
    if ((error as { code?: string }).code !== "EEXIST" || !wroteTmp) throw error;
    existing.push(path);
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

async function runCommand(argv: string[]) {
  const proc = Bun.spawn(argv, { env: sanitizedChildEnv(), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}
