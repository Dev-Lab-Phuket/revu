import { afterAll } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { testSandbox } from "../preload.ts";
import { codexFixtureFilesystem } from "./codex-fixture-filesystem.ts";

let restoreFilesystem: (() => void) | undefined;
afterAll(() => restoreFilesystem?.());

/** The preload owns the root and cleanup on every platform; never discover OS homes. */
export function codexFixture(prefix: string): string {
  if (!prefix || prefix.includes(sep) || prefix === "." || prefix === "..")
    throw new Error("Codex fixture prefix must be a single path component");
  const sandbox = realpathSync(testSandbox.sandbox);
  restoreFilesystem = codexFixtureFilesystem(sandbox);
  const path = realpathSync(mkdtempSync(join(sandbox, prefix)));
  const child = relative(sandbox, path);
  if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child))
    throw new Error("Codex fixture escaped preload sandbox");
  return path;
}
