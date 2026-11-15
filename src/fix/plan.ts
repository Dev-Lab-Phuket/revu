import { type FixPromptInput, renderFixPrompt } from "../output/fix-prompt.ts";
import type { Finding } from "../types.ts";

export interface FixTarget {
  fingerprint: string;
  file: string;
  line: number;
  end_line?: number;
}

export interface FixPlan {
  targets: FixTarget[];
  allowlist: string[];
  prompt_input: FixPromptInput;
  prompt: string;
}

export function buildFixPlan(input: FixPromptInput): FixPlan {
  const findings = new Map<string, Finding>();
  for (const finding of input.findings) {
    const target = targetFor(finding);
    const existing = findings.get(target.fingerprint);
    if (existing && !sameTarget(target, targetFor(existing))) {
      throw new Error("conflicting fix target fingerprint");
    }
    findings.set(target.fingerprint, finding);
  }
  if (findings.size === 0) throw new Error("fix plan requires at least one target");

  const selected = [...findings.values()].sort((a, b) => compareTarget(targetFor(a), targetFor(b)));
  const targets = selected.map(targetFor);
  const prompt_input = { ...input, findings: selected };
  return {
    targets,
    allowlist: [...new Set(targets.map((target) => target.file))].sort(compareBytes),
    prompt_input,
    prompt: renderFixPrompt(prompt_input),
  };
}

function targetFor(finding: Finding): FixTarget {
  const { fingerprint, file, line, end_line } = finding;
  if (!fingerprint?.match(/^[a-f0-9]{40}$/)) throw new Error("invalid fix target fingerprint");
  if (!safePath(file)) throw new Error("invalid fix target path");
  if (!Number.isSafeInteger(line) || line < 1) throw new Error("invalid fix target line");
  if (end_line !== undefined && (!Number.isSafeInteger(end_line) || end_line < line)) {
    throw new Error("invalid fix target end line");
  }
  return end_line === undefined ? { fingerprint, file, line } : { fingerprint, file, line, end_line };
}

function safePath(file: string): boolean {
  if (
    !file ||
    file.startsWith("/") ||
    file.includes("\\") ||
    [...file].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
    return false;
  const parts = file.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return false;
  const root = parts.at(0);
  return (
    !root || ![".git", ".github", "engine", ".revu.yaml", ".coderabbit.yaml"].includes(root.toLowerCase())
  );
}

function sameTarget(a: FixTarget, b: FixTarget): boolean {
  return a.file === b.file && a.line === b.line && a.end_line === b.end_line;
}

function compareTarget(a: FixTarget, b: FixTarget): number {
  return (
    compareBytes(a.file, b.file) ||
    a.line - b.line ||
    (a.end_line ?? a.line) - (b.end_line ?? b.line) ||
    compareBytes(a.fingerprint, b.fingerprint)
  );
}

function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}
