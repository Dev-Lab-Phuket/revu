import picomatch from "picomatch";
import YAML from "yaml";
import { resolveRepoConfig } from "../rules/config.ts";
import type { DiffHunk, ReviewInput } from "../types.ts";
import { git } from "./git.ts";

export type FileClassification = "source" | "test" | "docs" | "config";
export type ExclusionSource = string;
export type TrivialReason = "whitespace-only" | "dependency-version-only";

export interface PathExclusion {
  file: string;
  source: ExclusionSource;
}
export interface SelectionOptions {
  reviewIgnore?: string[];
  repoIgnore?: string[];
  fullHunks?: string[];
}
export interface TrivialChangeSource {
  mode: ReviewInput["mode"] | "changes" | "commit" | "pr";
  baseSha?: string;
  headSha?: string;
}
export interface SelectionResult {
  input: ReviewInput;
  excluded: PathExclusion[];
  classifications: Record<string, FileClassification>;
  full_hunks: string[];
  diagnostics: string[];
  originalFileCount: number;
}

const CONFIG_FILES = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Gemfile.lock",
  "Cargo.lock",
  "go.sum",
  "composer.lock",
  "Pipfile.lock",
]);
const MANIFEST_FILES = new Set([
  "package.json",
  "Gemfile",
  "Cargo.toml",
  "go.mod",
  "composer.json",
  "pyproject.toml",
]);
const GENERATED_ARTIFACT_GLOBS = [
  "**/*.generated.*",
  "**/generated/**",
  // MikroORM defaults to .snapshot-<dbName>.json in its migration output directory.
  "**/migrations/.snapshot-?*.json",
];
const matchesGeneratedArtifact = picomatch(GENERATED_ARTIFACT_GLOBS, { dot: true });

export const DEFAULT_REVIEW_IGNORE = [
  "**/*.lock",
  "**/bun.lockb",
  "**/package-lock.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "**/Gemfile.lock",
  "**/*.min.*",
  "**/*.map",
  "**/__snapshots__/**",
  "**/*.snap",
  ...GENERATED_ARTIFACT_GLOBS,
  "**/*.{png,jpg,jpeg,gif,webp,svg,ico,pdf,woff,woff2}",
];

export function effectiveReviewIgnore({
  reviewIgnore,
  repoIgnore,
}: Pick<SelectionOptions, "reviewIgnore" | "repoIgnore">): string[] {
  return [...(reviewIgnore ?? DEFAULT_REVIEW_IGNORE), ...(repoIgnore ?? [])];
}

export async function selectReviewInput(
  input: ReviewInput,
  options: SelectionOptions = {},
): Promise<SelectionResult> {
  const files = [...new Set(input.changed_files.map(normalizePath))].sort();
  const diagnostics: string[] = [];
  const seenDiagnostics = new Set<string>();
  const configCache = new Map<string, string | undefined>();
  const classifications = Object.fromEntries(files.map((file) => [file, classifyFile(file)]));
  const excluded = new Map<string, ExclusionSource>();
  const reviewIgnore = options.reviewIgnore ?? DEFAULT_REVIEW_IGNORE;
  const effectiveIgnore = effectiveReviewIgnore(options);
  applyIgnores(
    excluded,
    files,
    effectiveIgnore.slice(0, reviewIgnore.length),
    "review.ignore",
    diagnostics,
    seenDiagnostics,
  );
  applyIgnores(
    excluded,
    files,
    effectiveIgnore.slice(reviewIgnore.length),
    "repo.ignore",
    diagnostics,
    seenDiagnostics,
  );
  for (const file of files) {
    const source = await pathFilterExclusion(
      input.cwd,
      input.base_sha,
      file,
      diagnostics,
      seenDiagnostics,
      configCache,
    );
    if (source) excluded.set(file, source);
  }
  const excludedFiles = new Set(excluded.keys());
  const kept = files.filter((file) => !excludedFiles.has(file));
  return {
    input: {
      ...input,
      changed_files: kept,
      hunks: input.hunks.filter((hunk) => !excludedFiles.has(normalizePath(hunk.file))),
    },
    excluded: [...excluded.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([file, source]) => ({ file, source })),
    classifications,
    full_hunks: [...(options.fullHunks ?? [])].map(normalizePath).sort(),
    diagnostics,
    originalFileCount: files.length,
  };
}

export function isGeneratedArtifact(path: string): boolean {
  return matchesGeneratedArtifact(normalizePath(path));
}

/** Classify review paths, keeping explicit artifacts non-source even when ignores are disabled. */
export function classifyFile(path: string): FileClassification {
  const file = normalizePath(path);
  const name = file.split("/").at(-1) ?? file;
  const segments = file.split("/");
  // Lockfiles and generated artifacts outrank manifests and test/docs path heuristics.
  if (isLockfile(file) || /\.lock$/.test(name) || matchesGeneratedArtifact(file)) return "config";
  if (MANIFEST_FILES.has(name)) return "source";
  if (/\.html?$/.test(name) && segments.some((part) => /^mockups?(?:[._-]|$)/i.test(part))) return "docs";
  if (segments.some((part) => ["test", "tests", "spec", "__tests__"].includes(part))) return "test";
  if (/(^|[._-])(test|spec)\.[^.]+$/.test(name) || /_test\.[^.]+$/.test(name)) return "test";
  if (
    file.startsWith("docs/") ||
    /\.mdx?$/.test(name) ||
    (segments.length === 2 && segments[0] === "themes" && name.endsWith(".json"))
  )
    return "docs";
  if (isConfig(file, name)) return "config";
  return "source";
}

export async function detectTrivialChange(
  input: ReviewInput,
  source: TrivialChangeSource = { mode: input.mode, baseSha: input.base_sha, headSha: input.head_sha },
): Promise<{ reason: TrivialReason | null; diagnostics: string[] }> {
  const diagnostics: string[] = [];
  if (source.mode === "scan") return { reason: null, diagnostics };
  if (await whitespaceOnly(input, source, diagnostics)) return { reason: "whitespace-only", diagnostics };
  return { reason: dependencyVersionOnly(input) ? "dependency-version-only" : null, diagnostics };
}

function dependencyVersionOnly(input: ReviewInput): boolean {
  const files = input.changed_files.map(normalizePath);
  const hasLockfile = files.some(isLockfile);
  const hasManifest = files.some(isManifest);
  if (!hasLockfile || !hasManifest) return false;
  if (!files.every((file) => isLockfile(file) || isManifest(file))) return false;
  const manifestHunks = input.hunks.filter((hunk) => isManifest(normalizePath(hunk.file)));
  return (
    manifestHunks.length > 0 &&
    manifestHunks.every((hunk) => changedLines(hunk).length > 0 && changedLines(hunk).every(isVersionLine))
  );
}
function changedLines(hunk: DiffHunk): string[] {
  return hunk.text
    .split(/\r?\n/)
    .filter((line) => /^[+-](?![+-])/.test(line))
    .map((line) => line.slice(1).trim());
}
function isVersionLine(line: string): boolean {
  return (
    /^("[^"]+"|[A-Za-z0-9_.-]+)\s*[:=]\s*["^~><=]*\d/.test(line) ||
    /^\s*(version|dependencies|devDependencies|peerDependencies)\b/.test(line)
  );
}
async function whitespaceOnly(
  input: ReviewInput,
  source: TrivialChangeSource,
  diagnostics: string[],
): Promise<boolean> {
  const mode = source.mode;
  const args =
    mode === "changes"
      ? ["diff", "HEAD", "-w", "--quiet"]
      : mode === "staged"
        ? ["diff", "-w", "--quiet", "--cached"]
        : ["diff", "-w", "--quiet", source.baseSha ?? input.base_sha, source.headSha ?? input.head_sha];
  try {
    await git(input.cwd, args);
    return true;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (exitCode(msg) === 1) return false;
    diagnostics.push("Selection diagnostic: git diff -w failed");
    return false;
  }
}

function exitCode(message: string): number | undefined {
  return /\bexit (\d+)\b/.exec(message)?.[1] ? Number(/\bexit (\d+)\b/.exec(message)?.[1]) : undefined;
}
function applyIgnores(
  excluded: Map<string, ExclusionSource>,
  files: string[],
  patterns: string[],
  source: ExclusionSource,
  diagnostics: string[],
  seenDiagnostics: Set<string>,
) {
  const matchers = patterns.flatMap((pattern) => matcher(pattern, source, diagnostics, seenDiagnostics));
  for (const file of files) if (matchers.some((match) => match(file))) excluded.set(file, source);
}
async function pathFilterExclusion(
  repo: string,
  baseSha: string,
  file: string,
  diagnostics: string[],
  seenDiagnostics: Set<string>,
  configCache: Map<string, string | undefined>,
): Promise<ExclusionSource | undefined> {
  const cfg = await nearestBaseConfig(repo, baseSha, file, diagnostics, seenDiagnostics, configCache);
  if (!cfg) return undefined;
  for (const ignored of cfg.ignored)
    addDiagnostic(diagnostics, seenDiagnostics, `${cfg.path}: ignored ${ignored}`);
  let parsed: unknown;
  try {
    parsed = YAML.parse(cfg.text);
  } catch (error) {
    addDiagnostic(
      diagnostics,
      seenDiagnostics,
      `${cfg.path}: invalid YAML; path_filters ignored: ${message(error)}`,
    );
    return undefined;
  }
  const raw = (parsed as { reviews?: { path_filters?: unknown } } | null)?.reviews?.path_filters;
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
    addDiagnostic(
      diagnostics,
      seenDiagnostics,
      `${cfg.path}: reviews.path_filters must be string[]; ignored`,
    );
    return undefined;
  }
  const rel = cfg.dir ? file.slice(cfg.dir.length + 1) : file;
  const includes = raw
    .filter((pattern) => !pattern.startsWith("!"))
    .flatMap((pattern) => matcher(pattern, `${cfg.path} reviews.path_filters`, diagnostics, seenDiagnostics));
  const excludes = raw
    .filter((pattern) => pattern.startsWith("!"))
    .flatMap((pattern) =>
      matcher(pattern.slice(1), `${cfg.path} reviews.path_filters`, diagnostics, seenDiagnostics),
    );
  if (excludes.some((match) => match(rel))) return `${cfg.path} reviews.path_filters`;
  if (includes.length > 0 && !includes.some((match) => match(rel))) return `${cfg.path} reviews.path_filters`;
  return undefined;
}
async function nearestBaseConfig(
  repo: string,
  baseSha: string,
  file: string,
  diagnostics: string[],
  seenDiagnostics: Set<string>,
  configCache: Map<string, string | undefined>,
) {
  return resolveRepoConfig(file, async (path) => {
    const key = `${baseSha}:${path}`;
    if (!configCache.has(key)) {
      configCache.set(key, await gitShow(repo, baseSha, path, diagnostics, seenDiagnostics));
    }
    return configCache.get(key);
  });
}
async function gitShow(
  repo: string,
  baseSha: string,
  path: string,
  diagnostics: string[],
  seenDiagnostics: Set<string>,
): Promise<string | undefined> {
  try {
    return await git(repo, ["show", `${baseSha}:${path}`], undefined, false);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!msg.includes("exists on disk, but not in") && !msg.includes("does not exist")) {
      addDiagnostic(diagnostics, seenDiagnostics, `git show ${path} failed open: ${msg}`);
    }
    return undefined;
  }
}
function isConfig(file: string, name: string): boolean {
  return (
    CONFIG_FILES.has(name) ||
    file.startsWith(".github/workflows/") ||
    /(^|\/).?(github|gitlab-ci|circleci|dependabot).ya?ml$/.test(file)
  );
}
function normalizePath(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  return normalized
    .split("/")
    .filter((part) => part && part !== "." && part !== "..")
    .join("/");
}
function matcher(
  pattern: string,
  source: string,
  diagnostics: string[],
  seenDiagnostics = new Set<string>(),
): ((file: string) => boolean)[] {
  const normalized = normalizePath(pattern);
  if (!normalized || pattern.includes("..")) {
    addDiagnostic(diagnostics, seenDiagnostics, `${source}: ignored unsafe pattern ${pattern}`);
    return [];
  }
  try {
    return [picomatch(normalized, { dot: true })];
  } catch (error) {
    addDiagnostic(
      diagnostics,
      seenDiagnostics,
      `${source}: ignored malformed pattern ${pattern}: ${message(error)}`,
    );
    return [];
  }
}
function addDiagnostic(diagnostics: string[], seen: Set<string>, value: string): void {
  const bounded = value.replace(/\s+/g, " ").slice(0, 500);
  if (diagnostics.length >= 10 || seen.has(bounded)) return;
  seen.add(bounded);
  diagnostics.push(bounded);
}
function isLockfile(file: string): boolean {
  return CONFIG_FILES.has(file.split("/").at(-1) ?? file);
}
function isManifest(file: string): boolean {
  return MANIFEST_FILES.has(file.split("/").at(-1) ?? file);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
