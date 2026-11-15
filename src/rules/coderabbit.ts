import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import picomatch from "picomatch";
import YAML from "yaml";
import { sanitizedChildEnv } from "../child-env.ts";
import type { MatchedRule } from "../types.ts";
import { type RepoConfigSource, resolveRepoConfig } from "./config.ts";

const DOC_RE = /(?:^|[\s(])([\w./-]+\.md)\b/g;
type Matcher = (path: string) => boolean;

export interface MatchRulesOptions {
  baseSha?: string;
  agentsMdRules?: boolean;
}

export async function matchRules(
  repo: string,
  files: string[],
  docTokenBudget = 4_000,
  options: MatchRulesOptions = {},
): Promise<Map<string, MatchedRule[]>> {
  const root = await realpath(repo);
  const cache = new Map<string, string | undefined>();
  const docs = new Map<string, { path: string; text: string } | undefined>();
  const result = new Map<string, MatchedRule[]>();
  for (const file of files.map(normalizePath).sort()) {
    const cfg = await nearestConfig(root, file, cache);
    const matched: MatchedRule[] = [];
    if (!cfg) {
      if (options.agentsMdRules !== false && options.baseSha) {
        result.set(file, await agentsRules(root, file, options.baseSha, docTokenBudget));
      } else {
        result.set(file, []);
      }
      continue;
    }
    const relToConfig = normalizePath(relative(dirname(cfg.source), resolve(root, file)));
    for (const entry of cfg.entries) {
      if (!entry.match(relToConfig)) continue;
      matched.push({
        rule_id: ruleId(cfg.sourceKind, entry.path, entry.instructions),
        path: entry.path,
        instructions: entry.instructions,
        source: cfg.source,
        docs: await docsFor(root, dirname(cfg.source), entry.instructions, docTokenBudget, docs),
      });
    }
    if (options.agentsMdRules !== false && options.baseSha) {
      for (const rule of await agentsRules(root, file, options.baseSha, docTokenBudget)) {
        if (!matched.some((existing) => existing.rule_id === rule.rule_id)) matched.push(rule);
      }
    }
    result.set(file, matched);
  }
  return result;
}

export interface MatchedRules {
  rules: Map<string, MatchedRule[]>;
  diagnostics: string[];
}

export async function matchRulesWithDiagnostics(
  repo: string,
  files: string[],
  docTokenBudget = 4_000,
  options: MatchRulesOptions = {},
): Promise<MatchedRules> {
  const root = await realpath(repo);
  const cache = new Map<string, string | undefined>();
  const diagnostics = new Set<string>();
  for (const file of files.map(normalizePath).sort()) {
    const config = await nearestConfig(root, file, cache);
    if (config) addIgnoredDiagnostics(diagnostics, config);
  }
  return { rules: await matchRules(root, files, docTokenBudget, options), diagnostics: [...diagnostics] };
}
export async function coderabbitNitpicks(repo: string): Promise<boolean | undefined> {
  try {
    const config = await resolveRepoConfig(".revu.yaml", async (path) =>
      readFile(resolve(repo, path), "utf8").catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }),
    );
    const profile = (YAML.parse(config?.text ?? "") as { reviews?: { profile?: unknown } } | null)?.reviews
      ?.profile;
    return profile === "chill" ? false : profile === "assertive" ? true : undefined;
  } catch {
    return undefined;
  }
}

export interface RuleEntry {
  path: string;
  instructions: string;
  match: Matcher;
}

interface RuleConfig {
  source: string;
  configPath: string;
  sourceKind: RepoConfigSource;
  ignored: string[];
  entries: RuleEntry[];
}

function addIgnoredDiagnostics(diagnostics: Set<string>, config: RuleConfig): void {
  for (const ignored of config.ignored) diagnostics.add(`${config.configPath}: ignored ${ignored}`);
}

async function nearestConfig(
  root: string,
  file: string,
  cache: Map<string, string | undefined>,
): Promise<RuleConfig | null> {
  const config = await resolveRepoConfig(file, async (path) => {
    if (!cache.has(path)) {
      const text = await readFile(resolve(root, path), "utf8").catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      cache.set(path, text);
    }
    return cache.get(path);
  });
  return config
    ? {
        ...parseCoderabbitConfig(resolve(root, config.path), config.text, config.source),
        configPath: config.path,
        ignored: config.ignored,
      }
    : null;
}

export function parseCoderabbitConfig(
  path: string,
  source: string,
  sourceKind: RepoConfigSource,
): RuleConfig {
  let parsed: unknown;
  try {
    parsed = YAML.parse(source);
  } catch (error) {
    throw new Error(`${path}: invalid YAML: ${message(error)}`);
  }
  const raw = (parsed as { reviews?: { path_instructions?: unknown } } | null)?.reviews?.path_instructions;
  const pathInstructions = raw === undefined ? [] : raw;
  if (!Array.isArray(pathInstructions))
    throw new Error(`${path}: reviews.path_instructions must be an array`);
  const entries = pathInstructions.map((item, index) => {
    const row = item as { path?: unknown; instructions?: unknown };
    if (typeof row.path !== "string" || typeof row.instructions !== "string")
      throw new Error(`${path}: reviews.path_instructions[${index}] needs path and instructions strings`);
    const pattern = normalizePath(row.path);
    return { path: pattern, instructions: row.instructions, match: picomatch(pattern, { dot: true }) };
  });
  return { source: path, configPath: path, sourceKind, ignored: [], entries };
}

async function docsFor(
  root: string,
  base: string,
  text: string,
  budget: number,
  cache: Map<string, { path: string; text: string } | undefined>,
): Promise<{ path: string; text: string }[]> {
  const out: { path: string; text: string }[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(DOC_RE)) {
    const raw = match[1];
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    const target = await safeDoc(root, base, raw).catch(() => undefined);
    if (!target) continue;
    if (!cache.has(target.abs)) {
      const body = await readFile(target.abs, "utf8").catch(() => undefined);
      cache.set(
        target.abs,
        body === undefined ? undefined : { path: target.rel, text: body.slice(0, budget * 4) },
      );
    }
    const doc = cache.get(target.abs);
    if (doc) out.push(doc);
  }
  return out;
}

async function agentsRules(
  root: string,
  file: string,
  baseSha: string,
  budget: number,
): Promise<MatchedRule[]> {
  const out: MatchedRule[] = [];
  const seen = new Set<string>();
  for (const rel of conventionPaths(file)) {
    const text = await gitShow(root, baseSha, rel);
    if (!text) continue;
    const path = rel.endsWith("/AGENTS.md") || rel.endsWith("/CLAUDE.md") ? dirname(rel) : "";
    const pattern = path === "" ? "**" : `${path}/**`;
    const rule: MatchedRule = {
      rule_id: `agents:${rel}`,
      path: pattern,
      instructions: stripToolBlocks(text).slice(0, budget * 4),
      source: `${root}/${rel}@${baseSha}`,
      docs: [],
    };
    if (rule.instructions.trim() && !seen.has(rule.rule_id)) {
      seen.add(rule.rule_id);
      out.push(rule);
    }
  }
  return out;
}

function conventionPaths(file: string): string[] {
  const dir = dirname(normalizePath(file));
  const dirs = ["", ...(dir === "." ? [] : dir.split("/").filter(Boolean))];
  const paths: string[] = [];
  for (let i = 0; i < dirs.length; i++) {
    const dir = dirs
      .slice(0, i + 1)
      .filter(Boolean)
      .join("/");
    paths.push(dir ? `${dir}/AGENTS.md` : "AGENTS.md", dir ? `${dir}/CLAUDE.md` : "CLAUDE.md");
  }
  return paths;
}

async function gitShow(root: string, baseSha: string, path: string): Promise<string | undefined> {
  const proc = Bun.spawn(["git", "-C", root, "show", `${baseSha}:${path}`], {
    env: sanitizedChildEnv(),
    stdout: "pipe",
    stderr: "ignore",
  });
  const [text, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return exit === 0 ? text : undefined;
}

function stripToolBlocks(text: string): string {
  return text.replace(/<!--\s*([A-Za-z0-9_.-]+):start\s*-->[\s\S]*?<!--\s*\1:end\s*-->/g, "").trim();
}

async function safeDoc(
  root: string,
  base: string,
  raw: string,
): Promise<{ abs: string; rel: string } | undefined> {
  const configRoot = await realpath(base);
  const abs = resolve(configRoot, raw);
  if (abs !== configRoot && !abs.startsWith(`${configRoot}/`)) return undefined;
  const stat = await lstat(abs).catch(() => undefined);
  if (!stat?.isFile()) return undefined;
  const real = await realpath(abs);
  if (!real.startsWith(`${configRoot}/`)) return undefined;
  return { abs: real, rel: normalizePath(relative(root, real)) };
}

export function ruleId(source: RepoConfigSource, path: string, instructions: string): string {
  return `${source}:${path}#${slug(instructions.split(/\r?\n/)[0] ?? "rule")}`;
}

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60) || "rule"
  );
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
