import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { sanitizedChildEnv } from "../child-env.ts";
import { type FixPromptInput, renderFixPrompt } from "../output/fix-prompt.ts";

export type SystemActionReceipt =
  | { status: "committed"; location: "clipboard" | string }
  | { status: "failed"; message: string };

export interface CopyFixPromptInput {
  repo: string;
  selection: "selected" | "all";
  prompt?: string;
  renderInput?: FixPromptInput;
}

export interface EditorInput {
  repo: string;
  file: string;
  line: number;
}

type Child = {
  exited: Promise<number>;
  stdin?: { write(text: string): unknown; end(): unknown };
};

type Spawn = (command: string[], options: Record<string, string>) => Child;

export interface SystemActionDeps {
  spawn?: Spawn;
  env?: Record<string, string | undefined>;
  realpath?: typeof realpath;
  stat?: typeof stat;
  mkdir?: typeof mkdir;
  writeFile?: typeof writeFile;
  lstat?: typeof lstat;
  rename?: typeof rename;
  unlink?: typeof unlink;
  render?: (input: FixPromptInput) => string;
}

export async function copyFixPrompt(
  input: CopyFixPromptInput,
  deps: SystemActionDeps = {},
): Promise<SystemActionReceipt> {
  try {
    const render = deps.render ?? renderFixPrompt;
    let prompt: string;
    if (input.prompt === undefined) {
      if (!input.renderInput) throw new Error("fix prompt input is required");
      prompt = render(input.renderInput);
    } else {
      prompt = input.prompt;
    }
    for (const command of [["pbcopy"], ["xclip", "-selection", "clipboard"]]) {
      if (await writeClipboard(command, prompt, deps.spawn ?? bunSpawn))
        return { status: "committed", location: "clipboard" };
    }
    return writeFallback(input.repo, prompt, deps);
  } catch (error) {
    return { status: "failed", message: `fix prompt unavailable: ${message(error)}` };
  }
}

export async function openInEditor(
  input: EditorInput,
  deps: SystemActionDeps = {},
): Promise<SystemActionReceipt> {
  if (!Number.isInteger(input.line) || input.line < 1)
    return { status: "failed", message: "editor unavailable: line must be a positive integer" };
  const editor = (deps.env ?? process.env).EDITOR;
  if (!editor || editor.trim() !== editor || /\s/.test(editor))
    return { status: "failed", message: "editor unavailable: EDITOR must name one executable" };
  try {
    const root = await (deps.realpath ?? realpath)(input.repo);
    const target = safePath(root, input.file);
    if (!target) return { status: "failed", message: "editor unavailable: file escapes repository" };
    const canonical = await (deps.realpath ?? realpath)(target);
    if (!inside(root, canonical) || !(await (deps.stat ?? stat)(canonical)).isFile())
      return { status: "failed", message: "editor unavailable: file is not a regular repository file" };
    const exit = await (deps.spawn ?? bunSpawn)([editor, `+${input.line}`, canonical], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }).exited;
    return exit === 0
      ? { status: "committed", location: canonical }
      : { status: "failed", message: `editor failed: exit ${exit}` };
  } catch (error) {
    return { status: "failed", message: `editor unavailable: ${message(error)}` };
  }
}

async function writeClipboard(command: string[], prompt: string, spawn: Spawn): Promise<boolean> {
  try {
    const child = spawn(command, { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    child.stdin?.write(prompt);
    child.stdin?.end();
    return (await child.exited) === 0;
  } catch {
    return false;
  }
}

async function writeFallback(
  repo: string,
  prompt: string,
  deps: SystemActionDeps,
): Promise<SystemActionReceipt> {
  let temp: string | undefined;
  try {
    const resolveRealpath = deps.realpath ?? realpath;
    const root = await resolveRealpath(repo);
    if (!(await (deps.stat ?? stat)(root)).isDirectory()) throw new Error("repository is not a directory");
    const dir = await safeDir(root, deps);
    const target = join(dir, "fix-prompt.md");
    await safeTarget(target, dir, deps);
    temp = join(dir, `.fix-prompt.${randomUUID()}.tmp`);
    if ((await safeDir(root, deps)) !== dir) throw new Error(".revu changed before write");
    await (deps.writeFile ?? writeFile)(temp, prompt, "utf8");
    if ((await safeDir(root, deps)) !== dir) throw new Error(".revu changed during write");
    await safeTarget(target, dir, deps);
    if ((await safeDir(root, deps)) !== dir) throw new Error(".revu changed before rename");
    await safeTarget(target, dir, deps);
    await (deps.rename ?? rename)(temp, target);
    return { status: "committed", location: target };
  } catch (error) {
    return { status: "failed", message: `fix prompt unavailable: ${message(error)}` };
  } finally {
    if (temp) await (deps.unlink ?? unlink)(temp).catch(() => undefined);
  }
}

async function safeDir(root: string, deps: SystemActionDeps): Promise<string> {
  const requested = join(root, ".revu");
  const checkLstat = deps.lstat ?? lstat;
  if (await absent(checkLstat, requested)) {
    try {
      await (deps.mkdir ?? mkdir)(requested);
    } catch (error) {
      if (code(error) !== "EEXIST") throw error;
    }
  }
  const entry = await checkLstat(requested);
  if (entry.isSymbolicLink() || !entry.isDirectory())
    throw new Error(".revu is not a directory in repository");
  const dir = await (deps.realpath ?? realpath)(requested);
  if (!inside(root, dir) || !(await (deps.stat ?? stat)(dir)).isDirectory())
    throw new Error(".revu escapes repository");
  return dir;
}

async function safeTarget(target: string, dir: string, deps: SystemActionDeps): Promise<void> {
  const entry = await existing(deps.lstat ?? lstat, target);
  if (!entry) return;
  const canonical = await (deps.realpath ?? realpath)(target);
  if (!inside(dir, canonical) || !(await (deps.stat ?? stat)(canonical)).isFile())
    throw new Error("fix prompt target is not a regular repository file");
}

async function existing<T>(read: (path: string) => Promise<T>, path: string): Promise<T | undefined> {
  try {
    return await read(path);
  } catch (error) {
    if (code(error) === "ENOENT") return undefined;
    throw error;
  }
}

async function absent(read: (path: string) => Promise<unknown>, path: string): Promise<boolean> {
  return (await existing(read, path)) === undefined;
}

function safePath(root: string, file: string): string | undefined {
  if (!file || isAbsolute(file) || /^[A-Za-z]:[\\/]/.test(file) || file.startsWith("~")) return undefined;
  const target = resolve(root, file);
  return inside(root, target) ? target : undefined;
}

function inside(root: string, target: string): boolean {
  return target.startsWith(root + sep);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function code(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;
}

function bunSpawn(command: string[], options: Record<string, string>): Child {
  return Bun.spawn(command, { ...options, env: sanitizedChildEnv() } as never) as unknown as Child;
}
