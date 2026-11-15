import { readFile, stat } from "node:fs/promises";
import path, { join } from "node:path";

export const CODEOWNERS_MAX_BYTES = 3 * 1024 * 1024;
export const CODEOWNERS_MAX_LINES = 10_000;
export const CODEOWNERS_MAX_RULES = 5_000;
export const CODEOWNERS_MAX_OWNERS = 100;
export const CODEOWNERS_MAX_DIAGNOSTICS = 100;
const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] as const;
const email = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const owner =
  /^(?:@[A-Za-z0-9][A-Za-z0-9-]*|@[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_-]*|[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)$/;

export interface CodeownersRule {
  pattern: string;
  owners: string[];
  line: number;
}
export interface Codeowners {
  path?: string;
  rules: CodeownersRule[];
  diagnostics: string[];
}

export async function loadCodeowners(cwd: string): Promise<Codeowners> {
  const diagnostics: string[] = [];
  for (const candidate of CODEOWNERS_PATHS) {
    const file = join(cwd, candidate);
    let size: number;
    try {
      const info = await stat(file);
      if (!info.isFile()) continue;
      size = info.size;
    } catch {
      continue;
    }
    if (size >= CODEOWNERS_MAX_BYTES) {
      diagnostic(diagnostics, `${candidate}: exceeds ${CODEOWNERS_MAX_BYTES} byte limit`);
      return { path: candidate, rules: [], diagnostics };
    }
    try {
      return parseCodeowners(await readFile(file, "utf8"), candidate);
    } catch {
      diagnostic(diagnostics, `${candidate}: unreadable`);
      return { path: candidate, rules: [], diagnostics };
    }
  }
  return { rules: [], diagnostics };
}

export function parseCodeowners(text: string, source = "CODEOWNERS"): Codeowners {
  const diagnostics: string[] = [];
  const rules: CodeownersRule[] = [];
  const lines = text.split(/\r?\n/);
  if (lines.length > CODEOWNERS_MAX_LINES) diagnostic(diagnostics, `${source}: line limit reached`);
  for (let index = 0; index < Math.min(lines.length, CODEOWNERS_MAX_LINES); index += 1) {
    const line = lines[index]?.trim() ?? "";
    if (!line || line.startsWith("#")) continue;
    const [pattern, ...owners] = line.split(/\s+/);
    if (!pattern || !validPattern(pattern)) {
      diagnostic(diagnostics, `${source}:${index + 1}: invalid pattern`);
      continue;
    }
    if (!owners.length || owners.length > CODEOWNERS_MAX_OWNERS || !owners.every(validOwner)) {
      diagnostic(diagnostics, `${source}:${index + 1}: invalid owners`);
      continue;
    }
    if (rules.length === CODEOWNERS_MAX_RULES) {
      diagnostic(diagnostics, `${source}: rule limit reached`);
      break;
    }
    rules.push({ pattern, owners, line: index + 1 });
  }
  return { path: source, rules, diagnostics };
}

export function matchCodeowners(codeowners: Codeowners, file: string): CodeownersRule | undefined {
  if (!isSafeRepoPath(file)) return undefined;
  let matched: CodeownersRule | undefined;
  for (const rule of codeowners.rules) if (matches(rule.pattern, file)) matched = rule;
  return matched;
}

export function isSafeRepoPath(value: string): boolean {
  if (!value || value.includes("\0") || value.includes("\\") || path.posix.isAbsolute(value)) return false;
  const normalized = path.posix.normalize(value);
  return (
    normalized === value &&
    normalized !== "." &&
    !normalized.startsWith("../") &&
    !value.split("/").includes("..")
  );
}

export function validOwner(value: string): boolean {
  return owner.test(value) && (!value.includes("@") || value.startsWith("@") || email.test(value));
}
function validPattern(pattern: string): boolean {
  return (
    pattern.length <= 1024 &&
    !pattern.startsWith("!") &&
    !/[\[\]\\]/.test(pattern) &&
    !pattern.includes("\0") &&
    !pattern.split("/").includes("..")
  );
}
function matches(pattern: string, file: string): boolean {
  const directory = pattern.endsWith("/");
  const raw = pattern.replace(/^\/+|\/+$/g, "");
  if (!raw) return false;
  const prefix = pattern.startsWith("/") || raw.includes("/") ? "" : "(?:.*/)?";
  return new RegExp(`^${prefix}${glob(raw)}${directory ? "(?:/.*)?" : ""}$`).test(file);
}
function glob(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] ?? "";
    if (char === "*") {
      if (value[index + 1] === "*") {
        while (value[index + 1] === "*") index += 1;
        if (value[index + 1] === "/") {
          out += "(?:[^/]+/)*";
          index += 1;
        } else out += ".*";
      } else out += "[^/]*";
    } else if (char === "?") out += "[^/]";
    else out += /[|\\{}()[\]^$+?.]/.test(char) ? `\\${char}` : char;
  }
  return out;
}
function diagnostic(diagnostics: string[], value: string): void {
  if (diagnostics.length < CODEOWNERS_MAX_DIAGNOSTICS) diagnostics.push(value);
}
