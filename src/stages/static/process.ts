import { lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { runProcess } from "../../runner/process.ts";
import type { ReviewInput } from "../../types.ts";
import type { StaticToolConfig } from "../static.ts";
import { parseStaticOutput } from "./parsers.ts";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export async function runCommand(
  argv: string[],
  cwd: string,
  env?: Record<string, string | undefined>,
): Promise<CommandResult> {
  return env
    ? runProcess(argv, { cwd, env, timeoutMs: 30_000, maxBytes: 10_000_000 })
    : runProcess(argv, { cwd, timeoutMs: 30_000, maxBytes: 10_000_000 });
}

export async function commandFor(tool: StaticToolConfig, input: ReviewInput): Promise<string[] | undefined> {
  if (!tool.cmd) return undefined;
  const files = await existingFiles(input);
  if (files.length === 0) return undefined;
  const argv = splitCommand(tool.cmd).flatMap((arg) => (arg === "{files}" ? ["--", ...files] : [arg]));
  if (tool.runner === "host") return argv;
  if (tool.runner === "mise") return ["mise", "exec", "--", ...argv];
  if (tool.runner === "docker" && tool.image)
    return [
      "docker",
      "run",
      "--rm",
      "--network",
      "none",
      "-u",
      `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
      "-v",
      `${input.cwd}:/app:ro`,
      "-w",
      "/app",
      tool.image,
      ...argv,
    ];
  return undefined;
}

export async function parseDownloadedArtifact(
  tool: StaticToolConfig,
  input: ReviewInput,
  download: (dest: string) => Promise<"ok" | "pending" | "missing">,
): Promise<{
  status: "ok" | "pending" | "skipped" | "failed";
  findings: ReturnType<typeof parseStaticOutput>;
  detail?: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), "revu-static-"));
  try {
    const status = await download(dir);
    if (status !== "ok")
      return {
        status: status === "missing" ? "skipped" : "pending",
        findings: [],
        detail: status === "missing" ? "artifact missing" : "workflow run pending",
      };
    const files = await regularFiles(dir);
    if (files.length === 0)
      return { status: "failed", findings: [], detail: "artifact contained no regular files" };
    const findings = [];
    const errors = [];
    let totalBytes = 0;
    for (const file of files) {
      const artifact = Bun.file(file);
      const size = artifact.size;
      totalBytes += size;
      if (size > 1_000_000 || totalBytes > 5_000_000) {
        errors.push("artifact byte cap exceeded");
        continue;
      }
      try {
        findings.push(...parseStaticOutput(tool.name, tool.format, await artifact.text(), input.cwd));
      } catch (error) {
        errors.push(message(error));
      }
    }
    if (findings.length === 0 && errors.length > 0)
      return { status: "failed", findings: [], detail: bound(errors.join("; ")) };
    return errors.length
      ? { status: "ok", findings, detail: bound(errors.join("; ")) }
      : { status: "ok", findings };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function existingFiles(input: ReviewInput): Promise<string[]> {
  const cwd = resolve(input.cwd);
  const files = [];
  for (const file of input.changed_files) {
    const full = resolve(cwd, file);
    const rel = relative(cwd, full);
    if (!rel || rel.startsWith("..") || rel.includes("\0")) continue;
    try {
      if ((await lstat(full)).isFile()) files.push(rel.split(sep).join("/"));
    } catch {}
  }
  return files.sort();
}

async function regularFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  await collectRegularFiles(dir, out);
  return out.sort().slice(0, 50);
}
async function collectRegularFiles(dir: string, out: string[]): Promise<void> {
  for (const name of (await readdir(dir)).sort()) {
    const path = join(dir, name);
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) await collectRegularFiles(path, out);
    else if (stat.isFile()) out.push(path);
  }
}

function splitCommand(command: string): string[] {
  const matches = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  return matches.map((part) => part.replace(/^(["'])(.*)\1$/, "$2"));
}
function bound(value: string): string {
  return value.length > 1_000 ? `${value.slice(0, 1_000)}…` : value;
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
