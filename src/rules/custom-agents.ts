import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import picomatch from "picomatch";
import { CUSTOM_AGENT_GLOB_OPTIONS, type CustomAgent } from "../config.ts";
import { isRepoRelativePath } from "../path.ts";

export const CUSTOM_AGENT_MAX_CODE_POINTS = 10_000;
const MAX_INSTRUCTION_BYTES = CUSTOM_AGENT_MAX_CODE_POINTS * 4 + 4;
export type CustomAgentDiagnosticCode =
  | "file-unsafe"
  | "file-missing"
  | "file-nonregular"
  | "file-unreadable"
  | "file-invalid-utf8"
  | "file-binary"
  | "instructions-empty"
  | "instructions-truncated";
export interface CustomAgentDiagnostic {
  code: CustomAgentDiagnosticCode;
  name: string;
  message: string;
}
export interface ResolvedCustomAgent {
  readonly name: string;
  readonly identity: `custom-agent:${string}`;
  readonly instructions: string;
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  readonly custom_agents_hash: string;
}
export interface ResolvedCustomAgents {
  readonly agents: readonly ResolvedCustomAgent[];
  readonly diagnostics: readonly CustomAgentDiagnostic[];
}

const digest = (value: readonly string[]) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const normalizeGlob = (value: string) =>
  value
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "");
const normalizePath = (value: string) => value.replaceAll("\\", "/").replace(/^\.\//, "");
const bounded = (text: string) => Array.from(text).slice(0, CUSTOM_AGENT_MAX_CODE_POINTS).join("");
const contains = (root: string, target: string) => {
  const path = relative(root, target);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
};
const diagnostic = (
  code: CustomAgentDiagnosticCode,
  name: string,
  message: string,
): CustomAgentDiagnostic => ({ code, name, message });
const matchers = new WeakMap<
  ResolvedCustomAgent,
  { include: (path: string) => boolean; exclude: (path: string) => boolean }
>();

async function readInstructions(
  path: string,
  name: string,
): Promise<{ text?: string; truncated?: boolean; diagnostic?: CustomAgentDiagnostic }> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return {
        diagnostic: diagnostic("file-nonregular", name, "agent file is not a regular file"),
      };
    }
    const handle = await open(path, "r");
    try {
      const bytes = Buffer.alloc(Math.min(stat.size, MAX_INSTRUCTION_BYTES));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      const value = bytes.subarray(0, bytesRead);
      if (value.includes(0))
        return { diagnostic: diagnostic("file-binary", name, "agent file contains NUL") };
      try {
        return {
          text: new TextDecoder("utf-8", { fatal: true }).decode(value, {
            stream: bytesRead < stat.size,
          }),
          truncated: bytesRead < stat.size,
        };
      } catch {
        return {
          diagnostic: diagnostic("file-invalid-utf8", name, "agent file is not valid UTF-8"),
        };
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      diagnostic: diagnostic(
        code === "ENOENT" ? "file-missing" : "file-unreadable",
        name,
        code === "ENOENT" ? "agent file is missing" : "agent file is unreadable",
      ),
    };
  }
}

export function matchesCustomAgent(agent: ResolvedCustomAgent, paths: readonly string[]): boolean {
  let compiled = matchers.get(agent);
  if (!compiled) {
    compiled = {
      include: agent.include.length ? picomatch([...agent.include], CUSTOM_AGENT_GLOB_OPTIONS) : () => true,
      exclude: agent.exclude.length ? picomatch([...agent.exclude], CUSTOM_AGENT_GLOB_OPTIONS) : () => false,
    };
    matchers.set(agent, compiled);
  }
  return paths
    .map(normalizePath)
    .filter(isRepoRelativePath)
    .some((path) => compiled.include(path) && !compiled.exclude(path));
}

export async function resolveCustomAgents(
  agents: readonly CustomAgent[],
  reviewedRoot: string,
): Promise<ResolvedCustomAgents> {
  const diagnostics: CustomAgentDiagnostic[] = [];
  if (agents.length === 0) return { agents: [], diagnostics: [] };
  const resolved: ResolvedCustomAgent[] = [];
  const root = await realpath(reviewedRoot);
  for (const agent of agents) {
    let text = agent.instructions;
    let truncated = false;
    if (agent.file) {
      if (!isRepoRelativePath(agent.file)) {
        diagnostics.push(diagnostic("file-unsafe", agent.name, "agent file is not repository-relative"));
        continue;
      }
      const candidate = resolve(root, agent.file);
      let real: string;
      try {
        real = await realpath(candidate);
      } catch {
        real = candidate;
      }
      if (!contains(root, real)) {
        diagnostics.push(diagnostic("file-unsafe", agent.name, "agent file escapes reviewed root"));
        continue;
      }
      const file = await readInstructions(real, agent.name);
      if (file.diagnostic) {
        diagnostics.push(file.diagnostic);
        continue;
      }
      text = file.text;
      truncated = file.truncated ?? false;
    }
    const instructions = bounded(text ?? "");
    if (truncated || Array.from(text ?? "").length > CUSTOM_AGENT_MAX_CODE_POINTS) {
      diagnostics.push(
        diagnostic("instructions-truncated", agent.name, "agent instructions truncated to 10000 code points"),
      );
    }
    if (!instructions) {
      diagnostics.push(diagnostic("instructions-empty", agent.name, "agent instructions are empty"));
      continue;
    }
    const name = agent.name.trim();
    const normalizedName = name.toLowerCase();
    const include = [...new Set((agent.include ?? []).map(normalizeGlob))].sort();
    const exclude = [...new Set((agent.exclude ?? []).map(normalizeGlob))].sort();
    resolved.push({
      name,
      identity: `custom-agent:${digest([normalizedName])}`,
      instructions,
      include,
      exclude,
      custom_agents_hash: digest([
        normalizedName,
        instructions,
        JSON.stringify(include),
        JSON.stringify(exclude),
      ]),
    });
  }
  return { agents: resolved, diagnostics };
}
