import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { sanitizedGitEnv } from "../child-env.ts";
import type { ReviewInput } from "../types.ts";
import { jsonPrefix } from "./gitnexus-response.ts";
import { type SnapshotDiagnostics, snapshotTimings } from "./gitnexus-snapshot-diagnostics.ts";
import {
  SnapshotCleanupError,
  type SnapshotProcess,
  runSnapshotProcess,
} from "./gitnexus-snapshot-process.ts";
import type { SnapshotProgress } from "./gitnexus-snapshot-progress.ts";
import {
  type SnapshotSession,
  type SnapshotSessionOptions,
  snapshotMcpSession,
} from "./gitnexus-snapshot-session.ts";

export const SNAPSHOT_LIMITS = Object.freeze({
  leaves: 10_000,
  blobBytes: 128 * 1024 * 1024,
  fileBytes: 512 * 1024,
  workers: 1,
  // Separate finite pre/post preparation budgets; analyzer waits for completion or cancellation.
  prepareMs: 240_000,
  outputBytes: 1024 * 1024,
});

export interface SnapshotAnalyzer {
  node: string;
  cli: string;
  /** Stable installed-library/runtime/schema identity, never a run path. */
  compatibility: string;
}
export interface SnapshotLaunch {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly repo: string;
}
class SnapshotProvenanceError extends Error {}

interface ValidationBudget {
  deadlineAt: number;
  signal: AbortSignal;
}
function checkBudget(budget: ValidationBudget) {
  budget.signal.throwIfAborted();
  if (Date.now() >= budget.deadlineAt) throw new Error("snapshot session deadline exceeded");
}
async function trustedSnapshotPath(path: string | undefined, excluded: readonly string[]): Promise<string> {
  const directories: string[] = [];
  for (const entry of (path ?? "").split(":")) {
    if (!isAbsolute(entry)) continue;
    try {
      const canonical = await realpath(entry);
      if (!(await stat(canonical)).isDirectory() || excluded.some((root) => contained(root, canonical)))
        continue;
      if (!directories.includes(canonical)) directories.push(canonical);
    } catch {
      /* Absent PATH entries cannot provide host binaries. */
    }
  }
  if (!directories.length) throw new Error("snapshot trusted host PATH unavailable");
  return directories.join(":");
}
export interface GitNexusIngestion {
  readonly status: "known" | "unknown";
  readonly files: readonly string[];
}
function ingestionMetadata(value: unknown): GitNexusIngestion {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.entries(value).some(
      ([file, hash]) =>
        !file ||
        file.startsWith("/") ||
        file.split("/").some((part) => part === ".." || !part) ||
        typeof hash !== "string" ||
        !/^[a-f0-9]{40,64}$/.test(hash),
    )
  )
    return Object.freeze({ status: "unknown", files: Object.freeze([]) });
  return Object.freeze({ status: "known", files: Object.freeze(Object.keys(value).sort()) });
}
interface PrivateSnapshot {
  readonly canonicalRepo: string;
  readonly head: string;
  readonly tree: string;
  readonly base: string;
  readonly graphRoot: string;
  readonly compatibility: string;
  readonly ingestion: GitNexusIngestion;
  readonly launch: SnapshotLaunch;
  readonly state: "ready" | "invalid" | "disposed";
  readonly reason: string | undefined;
  validate(budget?: ValidationBudget): Promise<boolean>;
  invalidate(reason: string): void;
  /** Register a close-and-settle callback before starting a graph session. */
  registerSession(close: () => Promise<void>): () => void;
  dispose(): Promise<{ artifacts: string[]; reason?: string }>;
}
export interface SnapshotOptions {
  repo: string;
  sourceRoot: string;
  base: string;
  head: string;
  tree?: string;
  signal?: AbortSignal;
  /** Host-owned seams only; never supplied by reviewed repository configuration. */
  analyzer?: SnapshotAnalyzer;
  process?: SnapshotProcess;
  env?: NodeJS.ProcessEnv;
  onDiagnostics?: (diagnostics: SnapshotDiagnostics) => void;
  onProgress?: (value: SnapshotProgress) => void;
}
interface SnapshotResult {
  binding?: PrivateSnapshot;
  reason?: string;
  artifacts?: string[];
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const oid = (value: string) => /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
const contained = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../"));
};

/** Only host PATH is retained: no runtime preload, credentials, GitNexus knobs or Git config. */
export function snapshotEnvironment(root: string, host: NodeJS.ProcessEnv = Bun.env): NodeJS.ProcessEnv {
  const clean = sanitizedGitEnv(host);
  return {
    PATH: clean.PATH,
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_STATE_HOME: join(root, "state"),
    TMPDIR: join(root, "tmp"),
    TMP: join(root, "tmp"),
    TEMP: join(root, "tmp"),
    GITNEXUS_HOME: join(root, "registry"),
    // Installed storage-resolver.js configuredStoragePath takes precedence over registry/local DB.
    // Separate storage permits tracked .gitnexus/run.cjs without adopting repository data.
    GITNEXUS_STORAGE_PATH: join(root, "storage"),
    GITNEXUS_LBUG_EXTENSION_INSTALL: "never",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/usr/bin/false",
    SSH_ASKPASS: "/usr/bin/false",
    GIT_LFS_SKIP_SMUDGE: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "5",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: join(root, "hooks"),
    GIT_CONFIG_KEY_1: "credential.helper",
    GIT_CONFIG_VALUE_1: "",
    GIT_CONFIG_KEY_2: "core.attributesFile",
    GIT_CONFIG_VALUE_2: "/dev/null",
    GIT_CONFIG_KEY_3: "core.excludesFile",
    GIT_CONFIG_VALUE_3: "/dev/null",
    GIT_CONFIG_KEY_4: "protocol.allow",
    GIT_CONFIG_VALUE_4: "never",
    LC_ALL: "C",
    NO_COLOR: "1",
  };
}

/** Resolve installed host CLI without executing a shim or repository launcher. */
export async function resolveSnapshotAnalyzer(host: NodeJS.ProcessEnv = Bun.env): Promise<SnapshotAnalyzer> {
  const nodePath = Bun.which("node", { PATH: host.PATH ?? "" });
  const binPath = Bun.which("gitnexus", { PATH: host.PATH ?? "" });
  if (!nodePath || !binPath) throw new Error("snapshot installed Node/GitNexus unavailable");
  const node = await realpath(nodePath);
  let cli = await realpath(binPath);
  if (!cli.endsWith("/dist/cli/index.js")) {
    const shim = await readFile(cli, "utf8");
    // aube/mise host-installation shim: inspect its declared target; never execute it.
    const target = shim.match(/^# aube-bin-shim v\d+ target=([^\r\n]+)$/m)?.[1];
    if (!target) throw new Error("snapshot unsupported installed CLI shim");
    cli = await realpath(resolve(dirname(cli), target));
  }
  if (!cli.endsWith("/dist/cli/index.js")) throw new Error("snapshot unsupported installed CLI entrypoint");
  const packageRoot = resolve(dirname(cli), "../..");
  const pkg = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  if (pkg.name !== "gitnexus") throw new Error("snapshot installed CLI package mismatch");
  // Contract is pinned to the inspected output layout; unknown installations fail optional.
  if (pkg.version !== "1.6.12") throw new Error("snapshot unsupported analyzer output contract");
  const schema = await readFile(join(packageRoot, "dist/core/lbug/schema.js"));
  const runtime = await stat(node);
  return {
    node,
    cli,
    compatibility: digest([
      "gitnexus-snapshot-v1",
      pkg.version,
      digest(schema.toString()),
      digest((await readFile(cli)).toString()),
      runtime.size,
      runtime.mtimeMs,
      process.platform,
      process.arch,
    ]),
  };
}

// Installed 1.6.12 index-only output set. Keep run.cjs and unrelated ordinary files.
// Prefixes include database sidecars/staging and atomic-write/lock siblings.
export function snapshotOutputCollision(path: string): boolean {
  if (path === ".gitnexus") return true;
  if (!path.startsWith(".gitnexus/")) return false;
  const name = path.slice(10).split("/")[0] ?? "";
  return [
    "lbug",
    "kuzu",
    "gitnexus.json",
    "meta.json",
    "analyze.lock",
    "parse-cache",
    "parsedfile-store",
    "parsedfile-cache",
    "branches",
    "graph-csv",
    ".gitignore",
  ].some((entry) => name === entry || name.startsWith(`${entry}.`) || name.startsWith(`${entry}-`));
}

interface Leaf {
  path: string;
  blob: string;
  size: number;
  kind: "file" | "link" | "gitlink";
}
function parseLeaves(text: string): Leaf[] {
  const leaves: Leaf[] = [];
  let bytes = 0;
  for (const record of text.split("\0")) {
    if (!record) continue;
    const match = record.match(/^(\d{6}) (blob|commit) ([a-f0-9]+) +([0-9]+|-)\t([\s\S]+)$/);
    const kind =
      match?.[1] === "160000" && match[2] === "commit" && match[4] === "-"
        ? "gitlink"
        : match?.[2] === "blob" && match[4] !== "-"
          ? match[1] === "120000"
            ? "link"
            : ["100644", "100755"].includes(match[1] ?? "")
              ? "file"
              : undefined
          : undefined;
    if (!match || !kind) throw new Error("snapshot unsupported tree entry");
    const path = match[5] ?? "";
    if (
      path.split("/").some((part) => !part || part === "." || part === "..") ||
      path.includes("\\") ||
      isAbsolute(path)
    )
      throw new Error("snapshot unsafe tree path");
    if (snapshotOutputCollision(path)) throw new Error(`snapshot mutable output collision: ${path}`);
    const size = kind === "gitlink" ? 0 : Number(match[4]);
    bytes += size;
    leaves.push({ path, blob: match[3] ?? "", size, kind });
    if (leaves.length > SNAPSHOT_LIMITS.leaves || bytes > SNAPSHOT_LIMITS.blobBytes)
      throw new Error("snapshot source preflight bound exceeded");
  }
  return leaves;
}

function provenanceJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw new SnapshotProvenanceError("snapshot malformed provenance JSON");
    throw error;
  }
}
async function jsonFile(path: string): Promise<Record<string, unknown>> {
  const info = await lstat(path);
  if (!info.isFile() || info.size > SNAPSHOT_LIMITS.outputBytes)
    throw new SnapshotProvenanceError("snapshot invalid graph metadata");
  const value = provenanceJson(await readFile(path, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new SnapshotProvenanceError("snapshot invalid graph metadata shape");
  return value as Record<string, unknown>;
}

async function preparePrivateSnapshot(options: SnapshotOptions): Promise<SnapshotResult> {
  const started = performance.now();
  let budgetStarted = performance.now();
  let deadlineAt = Date.now() + SNAPSHOT_LIMITS.prepareMs;
  const timings = snapshotTimings();
  let leafCount: number | null = null;
  let blobBytes: number | null = null;
  let analyzerOutputBytes = 0;
  let artifacts: SnapshotDiagnostics["artifacts"] = "none";
  const preparationBudget = () => {
    options.signal?.throwIfAborted();
    if (performance.now() - budgetStarted >= SNAPSHOT_LIMITS.prepareMs || Date.now() >= deadlineAt)
      throw new Error("snapshot deadline exceeded");
  };
  const enter = (phase: Parameters<typeof timings.enter>[0]) => {
    preparationBudget();
    timings.enter(phase);
  };
  const run = options.process ?? runSnapshotProcess;
  let root: string | undefined;
  let owned: Awaited<ReturnType<typeof lstat>> | undefined;
  let unsafeCleanup = false;
  let binding: PrivateSnapshot | undefined;
  try {
    if (![options.base, options.head].every(oid) || (options.tree !== undefined && !oid(options.tree)))
      throw new Error("snapshot invalid pinned object identity");
    preparationBudget();
    const canonicalRepo = await realpath(options.repo);
    const sourceRoot = await realpath(options.sourceRoot);
    const host = {
      ...(options.env ?? Bun.env),
      PATH: await trustedSnapshotPath((options.env ?? Bun.env).PATH, [canonicalRepo, sourceRoot]),
    };
    const analyzer = options.analyzer ?? (await resolveSnapshotAnalyzer(host));
    for (const path of [analyzer.node, analyzer.cli]) {
      if (!isAbsolute(path) || contained(canonicalRepo, path) || contained(sourceRoot, path))
        throw new Error("snapshot analyzer must be host installed");
    }
    enter("setup");
    root = await realpath(await mkdtemp(join(tmpdir(), "revu-gitnexus-snapshot-")));
    owned = await lstat(root);
    const ownedRoot = root;
    const ownedStat = owned;
    for (const name of ["home", "config", "data", "cache", "state", "tmp", "registry", "hooks", "template"])
      await mkdir(join(root, name), { mode: 0o700 });
    const baseEnv = snapshotEnvironment(root, host);
    const graphRoot = join(root, "graph");
    const gitPath = Bun.which("git", { PATH: host.PATH });
    if (!gitPath) throw new Error("snapshot Git unavailable");
    const git = await realpath(gitPath);
    await mkdir(join(root, "bin"), { mode: 0o700 });
    // Preserve host executable identity/signature; copied macOS Git can be SIGKILLed.
    await symlink(git, join(root, "bin/git"));
    const env = Object.freeze({ ...baseEnv, PATH: `${join(root, "bin")}:${host.PATH}` });
    let outputRemaining: number = SNAPSHOT_LIMITS.outputBytes;
    const command = async (
      argv: string[],
      cwd = graphRoot,
      preparation: boolean | ValidationBudget = true,
      stdin?: string,
    ) => {
      const budget = typeof preparation === "object" ? preparation : undefined;
      const currentSignal = budget?.signal ?? options.signal;
      currentSignal?.throwIfAborted();
      if (budget) checkBudget(budget);
      if (preparation === true) preparationBudget();
      const result = await run({
        argv,
        cwd,
        ...(stdin === undefined ? {} : { stdin }),
        env: { ...env, ...(timings.phase === "analysis" ? { GITNEXUS_RESPAWN_PROGRESS_TTY: "1" } : {}) },
        ...(preparation === true && timings.phase === "analysis"
          ? { waitForCompletion: true, onProgress: options.onProgress }
          : {}),
        ...(currentSignal ? { signal: currentSignal } : {}),
        deadlineAt:
          budget?.deadlineAt ??
          (preparation === true && timings.phase === "analysis"
            ? Number.POSITIVE_INFINITY
            : preparation
              ? Math.min(
                  deadlineAt,
                  Date.now() + Math.max(0, SNAPSHOT_LIMITS.prepareMs - (performance.now() - budgetStarted)),
                )
              : Date.now() + 5000),
        maxOutputBytes: preparation === true ? outputRemaining : SNAPSHOT_LIMITS.outputBytes,
        ...(preparation === true && timings.phase === "analysis"
          ? {
              onOutputBytes: (bytes: number) => {
                analyzerOutputBytes = bytes;
              },
            }
          : {}),
      });
      const bytes = Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr);
      if (preparation === true && timings.phase === "analysis")
        analyzerOutputBytes = Math.min(bytes, SNAPSHOT_LIMITS.outputBytes);
      if (preparation === true) outputRemaining -= bytes;
      if (bytes > (preparation === true ? outputRemaining + bytes : SNAPSHOT_LIMITS.outputBytes))
        throw new Error("snapshot output exceeded limit");
      if (result.exitCode !== 0) throw new Error("snapshot command failed");
      return result.stdout;
    };
    const gitRun = (
      args: string[],
      cwd = graphRoot,
      preparation: boolean | ValidationBudget = true,
      stdin?: string,
    ) => command([git, "--no-optional-locks", ...args], cwd, preparation, stdin);
    enter("clone");
    // Clone only locally; command-scoped protocol override cannot reach analyzer child Git.
    await gitRun(
      [
        "-c",
        "protocol.file.allow=always",
        "clone",
        "--local",
        "--no-hardlinks",
        "--no-checkout",
        `--template=${join(root, "template")}`,
        "--",
        canonicalRepo,
        graphRoot,
      ],
      root,
    );
    const config =
      "[core]\nrepositoryformatversion = 0\nfilemode = true\nbare = false\nlogallrefupdates = false\n";
    await writeFile(join(graphRoot, ".git/config"), config, { mode: 0o600 });
    const assertOwned = async () => {
      const current = await lstat(ownedRoot);
      if (
        !current.isDirectory() ||
        current.isSymbolicLink() ||
        current.dev !== ownedStat.dev ||
        current.ino !== ownedStat.ino ||
        (await realpath(ownedRoot)) !== ownedRoot
      )
        throw new SnapshotProvenanceError("snapshot ownership uncertain");
      for (const path of [
        graphRoot,
        join(graphRoot, ".git"),
        join(graphRoot, ".git/objects"),
        join(graphRoot, ".git/objects/info"),
      ]) {
        const info = await lstat(path);
        if (!info.isDirectory() || info.isSymbolicLink() || !contained(ownedRoot, await realpath(path)))
          throw new SnapshotProvenanceError("snapshot graph path mismatch");
      }
      try {
        await lstat(join(graphRoot, ".git/objects/info/alternates"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      throw new SnapshotProvenanceError("snapshot object alternates rejected");
    };
    enter("preflight");
    await assertOwned();
    if ((await gitRun(["rev-parse", "HEAD"], sourceRoot)).trim() !== options.head)
      throw new Error("snapshot source worktree/head/tree mismatch");
    for (const [label, object] of [
      ["base", options.base],
      ["head", options.head],
    ] as const) {
      let found: string;
      try {
        found = (await gitRun(["rev-parse", "--verify", `${object}^{commit}`])).trim();
      } catch (error) {
        if (error instanceof SnapshotCleanupError) throw error;
        options.signal?.throwIfAborted();
        if (error instanceof Error && /deadline|aborted|output exceeded/.test(error.message)) throw error;
        throw new Error(`snapshot missing ${label} commit`);
      }
      if (found !== object) throw new Error(`snapshot unequal ${label} commit`);
    }
    const observedTree = (await gitRun(["rev-parse", `${options.head}^{tree}`])).trim();
    options.tree ??= observedTree;
    if (observedTree !== options.tree)
      throw new Error(`snapshot tree mismatch expected=${options.tree} observed=${observedTree}`);
    const leaves = parseLeaves(await gitRun(["ls-tree", "-rlz", "--full-tree", options.head]));
    leafCount = leaves.length;
    blobBytes = leaves.reduce((sum, leaf) => sum + leaf.size, 0);
    const linkedLeaves = leaves.filter((leaf) => leaf.kind !== "file");
    enter("checkout");
    await gitRun(["update-ref", "--no-deref", "HEAD", options.head]);
    await gitRun(["read-tree", options.head]);
    if (linkedLeaves.length)
      await gitRun(
        ["update-index", "-z", "--skip-worktree", "--stdin"],
        graphRoot,
        true,
        linkedLeaves.map((leaf) => `${leaf.path}\0`).join(""),
      );
    await gitRun(["checkout-index", "-a", "-f", "-u"]);
    const verify = async (preparation: boolean | ValidationBudget) => {
      if (typeof preparation === "object") checkBudget(preparation);
      await assertOwned();
      if (
        (await gitRun(["rev-parse", "HEAD"], sourceRoot, preparation)).trim() !== options.head ||
        (await gitRun(["rev-parse", "HEAD^{tree}"], sourceRoot, preparation)).trim() !== options.tree
      )
        throw new SnapshotProvenanceError("snapshot source worktree/head/tree mismatch");
      if ((await readFile(join(graphRoot, ".git/config"), "utf8")) !== config)
        throw new SnapshotProvenanceError("snapshot Git configuration changed");
      if ((await gitRun(["rev-parse", "HEAD"], graphRoot, preparation)).trim() !== options.head)
        throw new SnapshotProvenanceError("snapshot HEAD mismatch");
      if ((await gitRun(["write-tree"], graphRoot, preparation)).trim() !== options.tree)
        throw new SnapshotProvenanceError("snapshot index tree mismatch");
      if (
        (
          await gitRun(["diff-files", "--raw", "--no-ext-diff", "--no-textconv"], graphRoot, preparation)
        ).trim()
      )
        throw new SnapshotProvenanceError("snapshot tracked content changed");
      // ls-files -d omits skip-worktree entries but, unlike diff-files, is not masked by
      // assume-unchanged: a cleared skip-worktree bit on an absent link path is listed here.
      // Output is empty unless provenance changed, so large link trees cost no output budget.
      if (linkedLeaves.length && (await gitRun(["ls-files", "-d", "-z"], graphRoot, preparation)))
        throw new SnapshotProvenanceError("snapshot index flags changed");
      // diff-files can trust stat caches; hash actual bytes independently of Git attributes.
      for (const leaf of leaves) {
        const path = join(graphRoot, leaf.path);
        if (leaf.kind !== "file") {
          // lstat follows intermediate components: ENOENT alone cannot prove safe absence.
          let ancestor = graphRoot;
          for (const part of leaf.path.split("/").slice(0, -1)) {
            ancestor = join(ancestor, part);
            const info = await lstat(ancestor).catch((error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return undefined;
              throw error;
            });
            // checkout-index need not create directories containing only skipped leaves.
            if (!info) break;
            if (
              !info.isDirectory() ||
              info.isSymbolicLink() ||
              !contained(graphRoot, await realpath(ancestor))
            )
              throw new SnapshotProvenanceError("snapshot tracked path changed");
          }
          const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined;
            throw error;
          });
          if (info) throw new SnapshotProvenanceError("snapshot tracked path changed");
        } else {
          const info = await lstat(path);
          if (
            !info.isFile() ||
            info.isSymbolicLink() ||
            info.size !== leaf.size ||
            !contained(graphRoot, await realpath(path))
          )
            throw new SnapshotProvenanceError("snapshot tracked path changed");
          const content = await readFile(path);
          const hash = createHash(options.head.length === 64 ? "sha256" : "sha1")
            .update(`blob ${content.length}\0`)
            .update(content)
            .digest("hex");
          if (hash !== leaf.blob) throw new SnapshotProvenanceError("snapshot tracked content changed");
        }
        if (typeof preparation === "object") checkBudget(preparation);
        else options.signal?.throwIfAborted();
        if (preparation === true) preparationBudget();
      }
    };
    enter("pre_validation");
    await verify(true);
    enter("analysis");
    await command([
      analyzer.node,
      analyzer.cli,
      "analyze",
      graphRoot,
      "--index-only",
      "--skip-fts",
      "--workers",
      "1",
      "--max-file-size",
      "512",
    ]);
    budgetStarted = performance.now();
    deadlineAt = Date.now() + SNAPSHOT_LIMITS.prepareMs;
    enter("post_validation");
    await verify(true);
    enter("metadata");
    const storageRoot = join(ownedRoot, "storage");
    for (const path of [storageRoot, join(ownedRoot, "registry")]) {
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink() || !contained(ownedRoot, await realpath(path)))
        throw new Error("snapshot graph storage path mismatch");
    }
    const metadata = await jsonFile(join(storageRoot, "gitnexus.json"));
    if (metadata.lastCommit === undefined) throw new Error("snapshot graph SHA missing");
    if (metadata.lastCommit !== options.head)
      throw new Error(
        `snapshot graph SHA mismatch expected=${options.head} observed=${String(metadata.lastCommit)}`,
      );
    if (typeof metadata.schemaFingerprint !== "string" || !metadata.runnerIdentity)
      throw new Error("snapshot runtime/schema incompatible");
    const registry = JSON.parse(await readFile(join(join(ownedRoot, "registry"), "registry.json"), "utf8"));
    if (!Array.isArray(registry) || registry.length !== 1 || registry[0]?.path !== graphRoot)
      throw new Error("snapshot private registry path mismatch");
    const receipt = metadata.runnerIdentity as Record<string, unknown>;
    // Paths in the installed receipt are diagnostics, not stable graph identity.
    const runtime = receipt.runtime as Record<string, unknown> | undefined;
    const build = receipt.build as Record<string, unknown> | undefined;
    const dependency = receipt.dependencyRuntime as Record<string, unknown> | undefined;
    if (
      receipt.schemaVersion !== 4 ||
      receipt.cliVersion !== "1.6.12" ||
      runtime?.executablePath !== analyzer.node ||
      runtime?.platform !== process.platform ||
      runtime?.architecture !== process.arch ||
      typeof runtime?.version !== "string" ||
      typeof build?.digest !== "string" ||
      typeof dependency?.digest !== "string"
    )
      throw new Error("snapshot runtime/schema incompatible");
    const compatibility = digest([
      analyzer.compatibility,
      metadata.schemaFingerprint,
      receipt.schemaVersion,
      receipt.cliVersion,
      runtime?.version,
      runtime?.platform,
      runtime?.architecture,
      runtime?.modulesAbi,
      build?.digest,
      dependency?.digest,
    ]);
    const metadataIdentity = digest([
      metadata.lastCommit,
      metadata.schemaFingerprint,
      metadata.runnerIdentity,
      metadata.fileHashes,
    ]);
    const sessions = new Set<() => Promise<void>>();
    let state: PrivateSnapshot["state"] = "ready";
    let reason: string | undefined;
    let disposing: ReturnType<PrivateSnapshot["dispose"]> | undefined;
    let processCleanupUncertain = false;
    const invalidate = (why: string) => {
      if (state === "ready") {
        state = "invalid";
        reason = why;
      }
    };
    binding = Object.freeze({
      canonicalRepo,
      base: options.base,
      head: options.head,
      tree: options.tree,
      graphRoot,
      compatibility,
      ingestion: ingestionMetadata(metadata.fileHashes),
      launch: Object.freeze({
        argv: Object.freeze([analyzer.node, analyzer.cli, "mcp"]),
        cwd: graphRoot,
        env,
        repo: graphRoot,
      }),
      get state() {
        return state;
      },
      get reason() {
        return reason;
      },
      invalidate,
      async validate(budget?: ValidationBudget) {
        if (state !== "ready") return false;
        try {
          await verify(budget ?? false);
          for (const path of [storageRoot, join(ownedRoot, "registry")]) {
            const info = await lstat(path);
            if (!info.isDirectory() || info.isSymbolicLink())
              throw new SnapshotProvenanceError("snapshot graph storage path mismatch");
          }
          const meta = await jsonFile(join(storageRoot, "gitnexus.json"));
          if (
            digest([meta.lastCommit, meta.schemaFingerprint, meta.runnerIdentity, meta.fileHashes]) !==
            metadataIdentity
          )
            throw new SnapshotProvenanceError("snapshot graph provenance changed");
          const inventory = provenanceJson(
            await readFile(join(join(ownedRoot, "registry"), "registry.json"), "utf8"),
          );
          if (!Array.isArray(inventory) || inventory.length !== 1 || inventory[0]?.path !== graphRoot)
            throw new SnapshotProvenanceError("snapshot private registry path mismatch");
          if (budget) checkBudget(budget);
          return state === "ready";
        } catch (error) {
          if (error instanceof SnapshotCleanupError) processCleanupUncertain = true;
          else if (!(error instanceof SnapshotProvenanceError) && budget) checkBudget(budget);
          invalidate(error instanceof Error ? error.message : "snapshot validation failed");
          return false;
        }
      },
      registerSession(close: () => Promise<void>) {
        if (state !== "ready") throw new SnapshotProvenanceError("snapshot graph unavailable");
        sessions.add(close);
        return () => {
          sessions.delete(close);
        };
      },
      dispose() {
        disposing ??= (async () => {
          invalidate("snapshot disposing");
          const closed = await Promise.allSettled(
            [...sessions].map((close) => Promise.resolve().then(close)),
          );
          if (closed.some((result) => result.status === "rejected"))
            return { artifacts: [ownedRoot], reason: "snapshot sessions did not settle" };
          if (processCleanupUncertain)
            return {
              artifacts: [ownedRoot],
              reason: "snapshot process cleanup uncertain; retained potentially in-use storage",
            };
          try {
            await assertOwned();
            await rm(ownedRoot, { recursive: true });
            state = "disposed";
            return { artifacts: [] };
          } catch {
            return { artifacts: [ownedRoot], reason: "snapshot ownership/cleanup uncertain" };
          }
        })();
        return disposing;
      },
    });
    preparationBudget();
    artifacts = "owned";
    return { binding };
  } catch (error) {
    unsafeCleanup = error instanceof SnapshotCleanupError;
    const reason = error instanceof Error ? error.message : "snapshot preparation failed";
    timings.fail(
      options.signal?.aborted
        ? "aborted"
        : preparationCode(
            error instanceof SnapshotCleanupError && error.cause instanceof Error
              ? error.cause.message
              : reason,
          ),
    );
    timings.enter("cleanup");
    if (binding) {
      binding.invalidate(reason);
      const cleanup = await binding.dispose();
      artifacts = cleanup.artifacts.length ? "retained" : "none";
      return { reason, ...cleanup };
    }
    if (root && owned && !unsafeCleanup) {
      try {
        const current = await lstat(root);
        if (
          !current.isDirectory() ||
          current.isSymbolicLink() ||
          current.dev !== owned.dev ||
          current.ino !== owned.ino ||
          (await realpath(root)) !== root
        )
          throw new Error("uncertain ownership");
        await rm(root, { recursive: true });
        return { reason };
      } catch {
        /* Preserve uncertain state; never delete an unproven root. */
      }
    }
    artifacts = root ? "retained" : "none";
    return { reason, ...(root ? { artifacts: [root] } : {}) };
  } finally {
    const diagnostics = timings.finish({
      leafCount,
      blobBytes,
      analyzerOutputBytes,
      processCleanup: unsafeCleanup ? "uncertain" : "settled",
      artifacts,
    });
    try {
      options.onDiagnostics?.(diagnostics);
    } catch {
      /* Telemetry cannot change availability or cancellation. */
    }
  }
}

export interface GitNexusSnapshotIdentity {
  readonly version: 1;
  readonly sourceRepo: string;
  readonly headSha: string;
  readonly treeOid: string;
  readonly analyzerIdentity: string;
}
export interface GitNexusChangedPath {
  readonly file: string;
  readonly applicability: "outside" | "source";
  readonly eligibility: "eligible" | "excluded" | "unknown";
  readonly reason?: string;
}
export interface GitNexusGraphBinding {
  readonly identity: GitNexusSnapshotIdentity;
  readonly cacheIdentity: string;
  readonly coverage: readonly GitNexusChangedPath[];
  readonly ingestion: GitNexusIngestion;
  isUsable(): boolean;
  withSession<T>(
    work: (
      call: (
        name: "detect_changes" | "impact" | "context",
        args: Record<string, unknown>,
      ) => Promise<unknown>,
      remainingMs: () => number,
    ) => Promise<T>,
    options: SnapshotSessionOptions,
  ): Promise<T>;
  dispose(): Promise<readonly string[]>;
}
export type GitNexusSnapshotPreparation =
  | { status: "ready"; binding: GitNexusGraphBinding }
  | { status: "not-applicable"; reason: string }
  | { status: "unavailable"; code: string; detail: string };
export interface GitNexusSnapshotOptions {
  signal?: AbortSignal;
  analyzer?: SnapshotAnalyzer;
  process?: SnapshotProcess;
  session?: SnapshotSession;
  /** Host-only environment seam for isolation tests; never repository config. */
  hostEnv?: NodeJS.ProcessEnv;
  onDiagnostics?: (diagnostics: SnapshotDiagnostics) => void;
  /** Host-only live telemetry; never persisted in review/cache/public protocol. */
  onProgress?: (value: SnapshotProgress) => void;
  /** Host diagnostic sink; failures never replace cancellation. */
  onCleanupWarning?: (note: string) => void;
}

function changedPathEligibility(files: readonly string[]): GitNexusChangedPath[] {
  return [...new Set(files)].sort().map((file): GitNexusChangedPath => {
    if (file.split("/").at(-1) === ".gitignore" || /[.](?:md|png|jpe?g|gif|webp|ico|woff2?|pdf)$/i.test(file))
      return Object.freeze({
        file,
        applicability: "outside",
        eligibility: "excluded",
        reason: "metadata/asset outside graph contract",
      });
    if (file.split("/").some((part) => part.startsWith(".")))
      return Object.freeze({
        file,
        applicability: "source",
        eligibility: "excluded",
        reason: "hidden source may not be ingested",
      });
    return Object.freeze({ file, applicability: "source", eligibility: "eligible" });
  });
}
function inventoryEntries(raw: unknown): Record<string, unknown>[] {
  let value = raw;
  if (value && typeof value === "object" && "content" in value) {
    const content = (value as { content?: unknown }).content;
    if (
      !Array.isArray(content) ||
      content.length !== 1 ||
      !content[0] ||
      typeof content[0] !== "object" ||
      content[0].type !== "text" ||
      typeof content[0].text !== "string"
    )
      throw new Error("snapshot malformed MCP inventory envelope");
    value = JSON.parse(jsonPrefix(content[0].text));
  }
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const pagination = record.pagination as { hasMore?: unknown } | undefined;
    if (pagination && pagination.hasMore !== false) throw new Error("snapshot incomplete MCP inventory");
    if (Array.isArray(record.repositories)) return record.repositories as Record<string, unknown>[];
    if (Array.isArray(record.repos)) return record.repos as Record<string, unknown>[];
  }
  throw new Error("snapshot malformed MCP inventory");
}

function preparationCode(reason: string): string {
  if (reason.includes("deadline")) return "timeout";
  if (reason.includes("aborted")) return "aborted";
  if (reason.includes("command failed")) return "command_failed";
  if (reason.includes("output exceeded")) return "output_limit";
  if (reason.includes("missing base")) return "missing_base";
  if (reason.includes("missing head")) return "missing_head";
  if (reason.includes("SHA missing")) return "missing_sha";
  if (reason.includes("SHA mismatch")) return "unequal_sha";
  if (reason.includes("runtime/schema")) return "incompatible_runtime";
  if (reason.includes("unsupported tree") || reason.includes("collision")) return "unsupported_tree";
  if (reason.includes("bound exceeded")) return "source_limit";
  if (reason.includes("alternates")) return "object_alternates";
  if (reason.includes("changed") || reason.includes("mismatch")) return "provenance_mismatch";
  return "preparation_failed";
}

export async function prepareGitNexusSnapshot(
  input: ReviewInput,
  options: GitNexusSnapshotOptions = {},
): Promise<GitNexusSnapshotPreparation> {
  options.signal?.throwIfAborted();
  if (input.mode !== "pr")
    return { status: "not-applicable", reason: "isolated graph applies to PR mode only" };
  const coverage = Object.freeze(changedPathEligibility(input.changed_files));
  if (!coverage.some((path) => path.applicability === "source"))
    return { status: "not-applicable", reason: "no graph-applicable files" };
  let diagnostics: SnapshotDiagnostics | undefined;
  const prepared = await preparePrivateSnapshot({
    repo: input.repo,
    sourceRoot: input.cwd,
    base: input.base_sha,
    head: input.head_sha,
    ...options,
    ...(options.hostEnv ? { env: options.hostEnv } : {}),
    onDiagnostics: (value) => {
      diagnostics = value;
      options.onDiagnostics?.(value);
    },
  });
  if (options.signal?.aborted) {
    const cleanup = prepared.binding ? await prepared.binding.dispose() : undefined;
    const notes = [...(prepared.artifacts ?? []), ...(cleanup?.artifacts ?? [])].map(
      (path) => `retained artifact: ${path.slice(0, 1024)}`,
    );
    for (const note of notes) {
      try {
        options.onCleanupWarning?.(note);
      } catch {
        /* Preserve the original cancellation. */
      }
    }
    options.signal.throwIfAborted();
  }
  if (!prepared.binding) {
    for (const path of prepared.artifacts ?? []) {
      try {
        options.onCleanupWarning?.(`retained artifact: ${path.slice(0, 1024)}`);
      } catch {
        /* Host-only warnings cannot change optional availability. */
      }
    }
    return {
      status: "unavailable",
      code: diagnostics?.failure?.code ?? preparationCode(prepared.reason ?? ""),
      detail: JSON.stringify({
        failure: diagnostics?.failure,
        processCleanup: diagnostics?.processCleanup,
        artifacts: diagnostics?.artifacts,
      }),
    };
  }
  const privateBinding = prepared.binding;
  const identity = Object.freeze({
    version: 1 as const,
    sourceRepo: privateBinding.canonicalRepo,
    headSha: privateBinding.head,
    treeOid: privateBinding.tree,
    analyzerIdentity: privateBinding.compatibility,
  });
  let usable = true;
  let tail: Promise<unknown> = Promise.resolve();
  let disposal: Promise<readonly string[]> | undefined;
  const activeSessions = new Set<AbortController>();
  const session = options.session ?? snapshotMcpSession;
  const binding: GitNexusGraphBinding = Object.freeze({
    identity,
    cacheIdentity: digest(identity),
    coverage,
    ingestion: privateBinding.ingestion,
    isUsable: () => usable && privateBinding.state === "ready",
    withSession<T>(
      work: (
        call: (
          name: "detect_changes" | "impact" | "context",
          args: Record<string, unknown>,
        ) => Promise<unknown>,
        remaining: () => number,
      ) => Promise<T>,
      sessionOptions: SnapshotSessionOptions,
    ): Promise<T> {
      if (
        !Number.isFinite(sessionOptions.timeoutMs) ||
        sessionOptions.timeoutMs <= 0 ||
        !Number.isSafeInteger(sessionOptions.maxOutputBytes) ||
        sessionOptions.maxOutputBytes <= 0
      )
        return Promise.reject(new Error("snapshot invalid session bounds"));
      const controller = new AbortController();
      const callerAbort = () => controller.abort(sessionOptions.signal?.reason);
      sessionOptions.signal?.addEventListener("abort", callerAbort, { once: true });
      activeSessions.add(controller);
      const deadline = Date.now() + sessionOptions.timeoutMs;
      let rejectInterrupted!: (error: unknown) => void;
      const interrupted = new Promise<never>((_, reject) => {
        rejectInterrupted = reject;
      });
      const interrupt = () => rejectInterrupted(controller.signal.reason);
      controller.signal.addEventListener("abort", interrupt, { once: true });
      const timer = setTimeout(
        () => controller.abort(new Error("snapshot session deadline exceeded")),
        sessionOptions.timeoutMs,
      );
      if (sessionOptions.signal?.aborted) callerAbort();
      const task = tail.then(async () => {
        controller.signal.throwIfAborted();
        if (!usable || Date.now() >= deadline)
          throw new Error("snapshot graph unavailable or session deadline exceeded");
        const budget = { deadlineAt: deadline, signal: controller.signal };
        if (!(await privateBinding.validate(budget))) {
          usable = false;
          throw new Error("snapshot graph provenance invalid");
        }
        checkBudget(budget);
        let result: T | undefined;
        let operationError: unknown;
        try {
          result = await session(
            privateBinding.launch,
            { ...sessionOptions, signal: controller.signal, timeoutMs: deadline - Date.now() },
            async (call, remaining) => {
              // Request interruption is not an affirmative inventory verdict.
              const inventory = await call("list_repos", {});
              let entries: Record<string, unknown>[];
              try {
                entries = inventoryEntries(inventory);
              } catch (error) {
                usable = false;
                throw error;
              }
              if (
                entries.length !== 1 ||
                entries[0]?.path !== privateBinding.graphRoot ||
                entries[0]?.lastCommit !== privateBinding.head
              ) {
                usable = false;
                throw new Error("snapshot MCP inventory path/SHA mismatch");
              }
              checkBudget(budget);
              return work(async (name, args) => {
                checkBudget(budget);
                if (!usable) throw new Error("snapshot graph unavailable");
                if (!["detect_changes", "impact", "context"].includes(name))
                  throw new Error("snapshot unsupported graph tool");
                const forbidden = [
                  "repo",
                  "worktree",
                  "cwd",
                  "revision",
                  "base",
                  "base_ref",
                  "head",
                  "head_ref",
                  "compare",
                  "scope",
                  "path",
                  "branch",
                ];
                if (Object.keys(args).some((key) => forbidden.includes(key)))
                  throw new Error("snapshot routing override rejected");
                const routed =
                  name === "detect_changes"
                    ? { repo: privateBinding.graphRoot, scope: "compare", base_ref: privateBinding.base }
                    : { ...args, repo: privateBinding.graphRoot };
                return call(name, routed);
              }, remaining);
            },
          );
        } catch (error) {
          if (error instanceof SnapshotCleanupError) {
            usable = false;
            privateBinding.registerSession(async () => {
              throw error;
            });
          }
          operationError = error;
        } finally {
          try {
            if (usable && !(await privateBinding.validate(budget))) usable = false;
          } catch (error) {
            // Caller interruption is not provenance failure; retain any primary error.
            if (!operationError) operationError = error;
          }
        }
        if (operationError) throw operationError;
        controller.signal.throwIfAborted();
        if (!usable) throw new Error("snapshot postvalidation failed");
        return result as T;
      });
      const settled = task.finally(() => {
        activeSessions.delete(controller);
        clearTimeout(timer);
        controller.signal.removeEventListener("abort", interrupt);
        sessionOptions.signal?.removeEventListener("abort", callerAbort);
      });
      tail = settled.catch(() => undefined);
      return Promise.race([settled, interrupted]);
    },
    dispose() {
      usable = false;
      for (const controller of activeSessions)
        controller.abort(new DOMException("Snapshot disposed", "AbortError"));
      disposal ??= (async () => {
        await tail;
        const result = await privateBinding.dispose();
        return Object.freeze([
          ...(result.reason ? ["snapshot process cleanup uncertain"] : []),
          ...result.artifacts.map((path) => `retained artifact: ${path.slice(0, 1024)}`),
        ]);
      })();
      return disposal;
    },
  });
  return { status: "ready", binding };
}
