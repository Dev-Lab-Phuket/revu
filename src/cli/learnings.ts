import { createHash, randomUUID } from "node:crypto";
import { link, lstat, open, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import learningConflictsPrompt from "../../prompts/learnings-conflicts.md" with { type: "text" };
import type { Config } from "../config.ts";
import { parseFencedJson } from "../feedback/classify.ts";
import { git, prepareBranchInput } from "../input/git.ts";
import {
  type LearningStore,
  atomicWriteText,
  learningRecordHash,
  withFilesystemLock,
  withMutationLock,
} from "../memory/learnings.ts";
import { matchRules } from "../rules/coderabbit.ts";
import { REPO_CONFIG_FILES, resolveRepoConfig } from "../rules/config.ts";
import type { Runner } from "../runner/runner.ts";
import type { Learning, MatchedRule } from "../types.ts";
import { resolveLearningContext } from "./learning-context.ts";

const conflictSchema = z.object({ conflict: z.boolean(), reason: z.string().max(300) }).strict();
const maxConflicts = 20;
const maxRuleFiles = 10_000;
export const __promotionTestHooks: {
  beforePublication?: (() => void | Promise<void>) | undefined;
  beforeNewTargetLink?: (() => void | Promise<void>) | undefined;
} = {};
type EditableLearning = Pick<Learning, "statement" | "scope" | "pattern"> &
  Partial<Pick<Learning, "rule_id">>;

export async function listLearningsCommand(opts: {
  repo?: string;
  scan?: boolean;
  rule?: string;
  config: Config;
  stdout?: (text: string) => void;
}): Promise<{ exitCode: number }> {
  const { store } = await storeFor(opts.repo, opts.config, opts.scan);
  const items = (await store.list()).filter((learning) => !opts.rule || learning.rule_id === opts.rule);
  opts.stdout?.(
    items
      .map((learning) =>
        [
          learning.id,
          learning.scope,
          learning.pattern,
          learning.rule_id ?? "-",
          learning.hits,
          learning.last_hit ?? "-",
          learningSourceLabel(learning),
          learning.statement,
        ].join("\t"),
      )
      .join("\n") || "No learnings",
  );
  return { exitCode: 0 };
}

export function learningSourceLabel(learning: Learning): string {
  return learning.source.origin === "cli"
    ? "local CLI"
    : learning.source.origin === "tui"
      ? "local TUI"
      : `PR #${learning.source.pr}`;
}

export async function learningSummary(
  repo: string | undefined,
  config: Config,
): Promise<{ repoKey: string; repoPath: string; count: number }> {
  const { store, repoKey, repoPath } = await storeFor(repo, config);
  return { repoKey, repoPath, count: (await store.list()).length };
}

export async function removeLearningCommand(opts: {
  id: string;
  repo?: string;
  scan?: boolean;
  config: Config;
  stdout?: (text: string) => void;
}): Promise<{ exitCode: number }> {
  const { store } = await storeFor(opts.repo, opts.config, opts.scan);
  const learning = await findLearning(store, opts.id);
  if (!(await store.removeIfUnchanged(learning.id, learning.source.thread, learningRecordHash(learning))))
    throw stale();
  opts.stdout?.(`Removed learning ${opts.id}`);
  return { exitCode: 0 };
}

export async function editLearningCommand(opts: {
  id: string;
  repo?: string;
  scan?: boolean;
  config: Config;
  fields: EditableLearning;
  stdout?: (text: string) => void;
}): Promise<{ exitCode: number }> {
  const { store } = await storeFor(opts.repo, opts.config, opts.scan);
  const learning = await findLearning(store, opts.id);
  if (Object.keys(opts.fields).length === 0) throw new Error("supply a learning field to edit");
  if (!(await store.updateIfUnchanged(learning.id, learningRecordHash(learning), opts.fields))) throw stale();
  opts.stdout?.(`Updated learning ${opts.id}`);
  return { exitCode: 0 };
}

export interface PromotionPreview {
  id: string;
  learningHash: string;
  targetPath: string;
  targetHash: string;
  targetExists: boolean;
  sourcePath?: string;
  sourceHash?: string;
  text: string;
  diff: string;
  warning?: string;
}
export async function previewLearningPromotion(opts: {
  id: string;
  repo?: string;
  scan?: boolean;
  config: Config;
  context?: { store: LearningStore; repoKey: string; repoPath: string; promotionRoot?: string };
}): Promise<PromotionPreview> {
  const {
    store,
    repoPath,
    promotionRoot = repoPath,
  } = opts.context ?? (await storeFor(opts.repo, opts.config, opts.scan));
  const learning = await findLearning(store, opts.id);
  const target = await promotionTarget(promotionRoot, learning.pattern);
  const before = await readPromotionTarget(target.path);
  const doc = YAML.parseDocument(before || "reviews: {}\n");
  if (doc.errors.length) throw new Error(`invalid YAML: ${doc.errors[0]?.message}`);
  if (!before && target.source) {
    const source = YAML.parseDocument(target.source.text);
    if (source.errors.length) throw new Error(`invalid YAML: ${source.errors[0]?.message}`);
    const reviews = source.get("reviews", true);
    if (reviews !== undefined) doc.set("reviews", reviews);
  }
  if (doc.getIn(["reviews", "path_instructions"], true) === undefined)
    doc.setIn(["reviews", "path_instructions"], doc.createNode([]));
  const entries = doc.getIn(["reviews", "path_instructions"], true);
  if (!YAML.isSeq(entries)) throw new Error("reviews.path_instructions must be an array");
  const pattern = configRelativePattern(learning.pattern, target);
  if (
    !entries.items.some(
      (item) =>
        YAML.isMap(item) && item.get("path") === pattern && item.get("instructions") === learning.statement,
    )
  )
    entries.add({ path: pattern, instructions: learning.statement });
  const text = String(doc);
  return {
    id: learning.id,
    learningHash: learningRecordHash(learning),
    targetPath: target.path,
    targetHash: hash(before),
    targetExists: target.exists,
    ...(target.source ? { sourcePath: target.source.path, sourceHash: hash(target.source.text) } : {}),
    text,
    diff: unifiedDiff(before, text, target.path),
    ...(learning.kind === "exception"
      ? {
          warning:
            "Promotion is for durable rules; time-bounded exceptions should remain learnings and be removed when obsolete.",
        }
      : {}),
  };
}

export async function applyLearningPromotion(opts: {
  preview: PromotionPreview;
  repo?: string;
  scan?: boolean;
  config: Config;
  context?: { store: LearningStore; repoKey: string; repoPath: string; promotionRoot?: string };
}): Promise<{ exitCode: number }> {
  const {
    store,
    repoPath,
    promotionRoot = repoPath,
  } = opts.context ?? (await storeFor(opts.repo, opts.config, opts.scan));
  return withMutationLock(store.path, async () => {
    const initial = await findLearning(store, opts.preview.id);
    if (learningRecordHash(initial) !== opts.preview.learningHash) throw stale();
    const initialTarget = await promotionTarget(promotionRoot, initial.pattern);
    if (initialTarget.path !== opts.preview.targetPath)
      throw new Error("promotion target changed; preview again");
    return withFilesystemLock(initialTarget.path, async () => {
      await __promotionTestHooks.beforePublication?.();
      const learning = await findLearning(store, opts.preview.id);
      if (learningRecordHash(learning) !== opts.preview.learningHash) throw stale();
      const target = await promotionTarget(promotionRoot, learning.pattern);
      if (target.path !== opts.preview.targetPath) throw new Error("promotion target changed; preview again");
      if (target.exists !== opts.preview.targetExists)
        throw new Error("promotion target changed; preview again");
      if (
        target.source?.path !== opts.preview.sourcePath ||
        (target.source && hash(target.source.text)) !== opts.preview.sourceHash
      )
        throw new Error("promotion source changed; preview again");
      if (hash(await readPromotionTarget(target.path)) !== opts.preview.targetHash)
        throw new Error("promotion target changed; preview again");
      if (opts.preview.targetExists) await atomicWriteText(target.path, opts.preview.text);
      else await writeNewPromotionTarget(target.path, opts.preview.text);
      return { exitCode: 0 };
    });
  });
}

export async function promoteLearningCommand(opts: {
  id: string;
  repo?: string;
  scan?: boolean;
  config: Config;
  confirm?: (preview: PromotionPreview) => Promise<boolean> | boolean;
  stdout?: (text: string) => void;
}): Promise<{ exitCode: number }> {
  const preview = await previewLearningPromotion(opts);
  opts.stdout?.(preview.diff);
  if (preview.warning) opts.stdout?.(preview.warning);
  if (!(await opts.confirm?.(preview))) throw new Error("promotion not confirmed");
  const result = await applyLearningPromotion({ ...opts, preview });
  opts.stdout?.(`Promoted learning ${opts.id}`);
  return result;
}

export type LearningConflictsResult = {
  status: "ok" | "partial" | "unknown" | "error";
  conflicts: { id: string; rule_id: string; reason: string }[];
  total?: number;
  examined?: number;
  truncated?: boolean;
  reason?: string;
};
export async function assessLearningConflicts(opts: {
  repo?: string;
  scan?: boolean;
  config: Config;
  context?: { store: LearningStore; repoKey: string; repoPath: string; promotionRoot?: string };
  runner?: Runner;
  rules?: MatchedRule[];
}): Promise<LearningConflictsResult> {
  const conflicts: LearningConflictsResult["conflicts"] = [];
  let examined = 0;
  try {
    const {
      store,
      repoPath,
      promotionRoot = repoPath,
    } = opts.context ?? (await storeFor(opts.repo, opts.config, opts.scan));
    const all = (await store.list()).filter((learning) => learning.scope === "repo");
    if (all.length > maxConflicts)
      return partial(conflicts, all.length, examined, "learning assessment cap reached");
    if (!all.length) return { status: "ok", conflicts, total: 0, examined, truncated: false };
    if (!opts.runner) return unknown(conflicts, all.length, examined, "classifier unavailable");
    const loaded = opts.rules ? { rules: opts.rules, truncated: false } : await effectiveRules(promotionRoot);
    if (loaded.truncated || loaded.rules.length > maxConflicts)
      return partial(conflicts, all.length, examined, "rule assessment cap reached");
    if (!loaded.rules.length)
      return unknown(conflicts, all.length, examined, "no effective YAML rules found");
    let input: Awaited<ReturnType<typeof prepareBranchInput>>;
    try {
      input = await prepareBranchInput(promotionRoot);
    } catch (error) {
      return unknown(conflicts, all.length, examined, message(error));
    }
    try {
      const rulesContext = loaded.rules
        .map((rule) => `${rule.rule_id} (${rule.path}): ${rule.instructions}`)
        .join("\n");
      for (const learning of all)
        for (const rule of loaded.rules) {
          if (examined >= maxConflicts)
            return partial(conflicts, all.length, examined, "learning/rule assessment cap reached");
          let result: Awaited<ReturnType<Runner["run"]>>;
          try {
            result = await opts.runner.run({
              agent: "classifier",
              model: opts.config.models.classifier,
              cwd: input.cwd,
              prompt: `${learningConflictsPrompt}\n\nTRACKED PATHS:\n${input.changed_files.join("\n")}\n\nLEARNING:\n${learning.statement}\n\nEFFECTIVE RULES:\n${rulesContext}\n\nCANDIDATE RULE (${rule.rule_id}):\n${rule.instructions}`,
            });
          } catch (error) {
            return examined
              ? partial(conflicts, all.length, examined, message(error))
              : unknown(conflicts, all.length, examined, message(error));
          }
          examined += 1;
          const parsed = parseFencedJson(result.text, conflictSchema);
          if (!parsed)
            return partial(conflicts, all.length, examined, "classifier returned invalid conflict result");
          if (parsed.conflict)
            conflicts.push({ id: learning.id, rule_id: rule.rule_id, reason: parsed.reason });
        }
      return { status: "ok", conflicts, total: all.length, examined, truncated: false };
    } finally {
      await input.cleanup();
    }
  } catch (error) {
    return examined
      ? partial(conflicts, 0, examined, message(error))
      : unknown(conflicts, 0, examined, message(error));
  }
}

async function findLearning(store: LearningStore, id: string): Promise<Learning> {
  const learning = (await store.list()).find((item) => item.id === id);
  if (!learning) throw new Error(`learning not found: ${id}`);
  return learning;
}
function stale(): Error {
  return new Error("learning changed; refresh and retry");
}
function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
function unifiedDiff(before: string, after: string, path: string): string {
  if (before === after) return `--- ${path}\n+++ ${path}\n`;
  return `--- ${path}\n+++ ${path}\n${before
    .split(/\r?\n/)
    .map((line) => `-${line}`)
    .join("\n")}\n${after
    .split(/\r?\n/)
    .map((line) => `+${line}`)
    .join("\n")}`;
}
type PromotionTarget = {
  path: string;
  dir: string;
  exists: boolean;
  source?: { path: string; text: string };
};

async function promotionTarget(repo: string, pattern: string): Promise<PromotionTarget> {
  const root = await realpath(repo);
  const config = await resolveRepoConfig(pattern, async (path) =>
    readFile(resolve(root, path), "utf8").catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }),
  );
  if (config?.source === "yaml" && !config.path.endsWith(".revu.yaml"))
    throw new Error(`applicable ${config.path} blocks promotion; migrate it to .revu.yaml first`);
  const dir = config?.dir ?? "";
  const logical = resolve(root, config?.source === "yaml" ? config.path : join(dir, ".revu.yaml"));
  const parent = await realpath(dirname(logical));
  if (!contained(root, parent)) throw new Error("promotion target escapes repository");
  const node = await lstat(logical).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (!node) {
    const source =
      config?.source === "coderabbit" ? { path: resolve(root, config.path), text: config.text } : undefined;
    return source ? { path: logical, dir, exists: false, source } : { path: logical, dir, exists: false };
  }
  if (node.isSymbolicLink()) throw new Error("promotion target must not be a symlink");
  if (!node.isFile()) throw new Error("promotion target is not a file");
  return { path: logical, dir, exists: true };
}
function configRelativePattern(pattern: string, target: PromotionTarget): string {
  const normalized = pattern.replace(/\\/g, "/");
  if (!target.dir) return normalized;
  const prefix = `${target.dir}/`;
  if (!normalized.startsWith(prefix))
    throw new Error(`learning pattern is outside selected config directory: ${target.dir}`);
  const relativePattern = normalized.slice(prefix.length);
  if (!relativePattern || relativePattern.startsWith("/") || relativePattern.split("/").includes(".."))
    throw new Error("learning pattern cannot be represented beneath selected config directory");
  return relativePattern;
}
async function readPromotionTarget(path: string): Promise<string> {
  return readFile(path, "utf8").catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  });
}

async function writeNewPromotionTarget(path: string, text: string): Promise<void> {
  const temp = join(dirname(path), `.${randomUUID()}.tmp`);
  let published = false;
  try {
    const file = await open(temp, "wx", 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await __promotionTestHooks.beforeNewTargetLink?.();
    await link(temp, path);
    published = true;
    const directory = await open(dirname(path), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch (error) {
    if (!published && isCode(error, "EEXIST")) throw new Error("promotion target changed; preview again");
    if (published) throw new Error(`promotion write outcome uncertain: ${message(error)}`);
    throw error;
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
function contained(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}
async function effectiveRules(repo: string): Promise<{ rules: MatchedRule[]; truncated: boolean }> {
  const tracked = (await git(repo, ["ls-files", "-z"], undefined, false)).split("\0").filter(Boolean);
  if (tracked.length > maxRuleFiles) return { rules: [], truncated: true };
  const configs = [
    ...REPO_CONFIG_FILES,
    ...tracked.filter((path) => REPO_CONFIG_FILES.some((name) => path.endsWith(`/${name}`))),
  ];
  const existingConfigs = (
    await Promise.all(
      configs.map(async (path) =>
        (await lstat(join(repo, path)).catch(() => undefined))?.isFile() ? path : undefined,
      ),
    )
  ).filter((path): path is string => Boolean(path));
  const paths = [...new Set([...tracked, ...existingConfigs])];
  const found = await matchRules(repo, paths);
  const rules = new Map<string, MatchedRule>();
  for (const rule of [...found.values()].flat())
    rules.set(`${rule.rule_id}\0${rule.path}\0${rule.instructions}\0${rule.source}`, rule);
  return { rules: [...rules.values()], truncated: false };
}
function partial(
  conflicts: LearningConflictsResult["conflicts"],
  total: number,
  examined: number,
  reason: string,
): LearningConflictsResult {
  return { status: "partial", conflicts, total, examined, truncated: true, reason };
}
function unknown(
  conflicts: LearningConflictsResult["conflicts"],
  total: number,
  examined: number,
  reason: string,
): LearningConflictsResult {
  return { status: "unknown", conflicts, total, examined, truncated: false, reason };
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
async function storeFor(repoOpt: string | undefined, config: Config, scan = false) {
  return resolveLearningContext({ config, cwd: repoOpt ?? process.cwd(), canonical: !scan });
}
