import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { basename, dirname } from "node:path";

/**
 * Linux's preload sandbox lives below sticky /tmp, intentionally refused by
 * production. Model only root-owned sticky sandbox ancestors as non-writable
 * in these offline tests. Do not chmod host directories, move fixtures outside
 * the sandbox, or weaken production checks. Children install the same view.
 * Credential files, private directories and their metadata remain real.
 */
let active: (() => void) | undefined;
export function codexFixtureFilesystem(sandbox: string, inspect = fs.lstatSync): () => void {
  if (active) return active;
  if (process.platform !== "linux") return () => {};
  const root = fs.realpathSync(sandbox);
  if (!basename(root).startsWith(".revu-test-")) throw new Error("Expected preload-owned Codex sandbox");
  const stat = inspect(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700)
    throw new Error("Codex fixture sandbox must be private and owned");
  const ancestors = new Set<string>();
  for (let current = dirname(root); ; current = dirname(current)) {
    const parent = inspect(current);
    if (parent.uid === 0 && parent.isDirectory() && parent.mode & 0o1000 && parent.mode & 0o022)
      ancestors.add(current);
    if (dirname(current) === current) break;
  }
  if (!ancestors.size) return () => {};
  const spy = spyOn(fs, "lstatSync").mockImplementation((...args: Parameters<typeof fs.lstatSync>) => {
    const metadata = inspect(...args);
    if (!metadata || typeof args[0] !== "string" || !ancestors.has(args[0])) return metadata;
    return Object.assign(Object.create(Object.getPrototypeOf(metadata)), metadata, {
      mode: typeof metadata.mode === "bigint" ? metadata.mode & ~0o022n : metadata.mode & ~0o022,
    });
  });
  active = () => {
    spy.mockRestore();
    active = undefined;
  };
  return active;
}
