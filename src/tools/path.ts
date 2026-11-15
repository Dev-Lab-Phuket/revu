import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import picomatch from "picomatch";

export interface SafeToolPath {
  path: string;
  realPath: string;
}

const globOptions = { dot: true, strictBrackets: true } as const;

export async function canonicalWorktreeRoot(root: string): Promise<string> {
  const realRoot = await realpath(root).catch(() => undefined);
  if (!realRoot || !(await stat(realRoot).catch(() => undefined))?.isDirectory())
    throw new Error("worktree root is unavailable");
  return realRoot;
}

export async function resolveToolPath(
  root: string,
  input: string,
  ignore: readonly string[] = [],
): Promise<SafeToolPath> {
  const matchesIgnore = ignore.length ? picomatch([...ignore], globOptions) : () => false;
  const normalizedInput = input.split(sep).join("/");
  if (
    !input ||
    hasControl(input) ||
    isAbsolute(input) ||
    matchesIgnore(normalizedInput) ||
    input.includes("\\") ||
    input.split("/").some((part) => part === ".." || part.toLowerCase() === ".git")
  )
    throw new Error("unsafe tool path");
  const realRoot = await canonicalWorktreeRoot(root);
  const realPath = await realpath(join(realRoot, input)).catch(() => undefined);
  if (!realPath || !(await stat(realPath).catch(() => undefined)))
    throw new Error("tool path is unavailable");
  const path = relative(realRoot, realPath).split(sep).join("/");
  if (
    !path ||
    path === ".." ||
    path.startsWith("../") ||
    isAbsolute(path) ||
    path.split("/").some((part) => part.toLowerCase() === ".git")
  )
    throw new Error("unsafe tool path");
  if (matchesIgnore(path)) throw new Error("ignored tool path");
  return { path, realPath };
}

function hasControl(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127;
  });
}
