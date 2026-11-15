import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import picomatch from "picomatch";
import type { GitNexusGraphBinding } from "../context/gitnexus-snapshot.ts";
import type { GitNexusToolConfig } from "./types.ts";

const PICOMATCH_OPTIONS = { dot: true, strictBrackets: true } as const;

export const TOOL_LAYER_VERSION = 1;

export interface ToolPolicyInput {
  ignore: readonly string[];
  gitnexus?: GitNexusToolConfig | { binding: GitNexusGraphBinding };
}

export interface ToolPolicy {
  readonly ignore: readonly string[];
  readonly gitnexus?: GitNexusToolConfig;
}

export function normalizeToolPolicy(input: ToolPolicyInput, warn?: (message: string) => void): ToolPolicy {
  const warned = new Set<string>();
  const reject = (pattern: string, reason: string) => {
    if (warned.has(pattern)) return;
    warned.add(pattern);
    if (warned.size <= 10) warn?.(`Tool policy ignored ${reason} pattern`);
  };
  const ignore = input.ignore
    .flatMap((raw) => {
      const trimmed = raw.trim();
      if (!trimmed) return [];
      if (trimmed.startsWith("!")) {
        reject(raw, "negated");
        return [];
      }
      const normalized = trimmed.replaceAll("\\", "/").replace(/^\.\//, "");
      if (isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized) || normalized.split("/").includes("..")) {
        reject(raw, "unsafe");
        return [];
      }
      const pattern = normalized.endsWith("/") ? `${normalized}**` : normalized;
      try {
        picomatch(pattern, PICOMATCH_OPTIONS);
        return [pattern];
      } catch {
        reject(raw, "invalid");
        return [];
      }
    })
    .filter((pattern, index, patterns) => patterns.indexOf(pattern) === index)
    .sort();
  const config = input.gitnexus;
  const gitnexus = config?.binding
    ? boundGitNexusConfig(config.binding)
    : config && "launcher" in config
      ? Object.freeze({ launcher: config.launcher, cwd: config.cwd, repo: config.repo })
      : undefined;
  return Object.freeze({ ignore: Object.freeze(ignore), ...(gitnexus ? { gitnexus } : {}) });
}

export function offeredTools(agentTools: readonly string[], policy: ToolPolicy): string[] {
  return agentTools.flatMap((tool) => {
    if (tool === "write_file") return [];
    if (tool !== "gitnexus") return [tool];
    return policy.gitnexus ? ["gitnexus_impact", "gitnexus_context"] : [];
  });
}

export function trustedGitNexusConfig(repoRoot: string): GitNexusToolConfig | undefined {
  const launcher = join(repoRoot, ".gitnexus", "run.cjs");
  try {
    if (!lstatSync(launcher).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return Object.freeze({ launcher, cwd: repoRoot, repo: repoRoot });
}

/** Host-only snapshot capability; legacy launcher fields are never used when bound. */
export function boundGitNexusConfig(binding: GitNexusGraphBinding): GitNexusToolConfig {
  return Object.freeze({ launcher: "", cwd: "", repo: binding.identity.sourceRepo, binding });
}
