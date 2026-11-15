import * as fs from "node:fs";
import { basename, dirname } from "node:path";

export type { Stats } from "node:fs";
// Explicit re-exports avoid Bun 1.4.4's compiled builtin export-star binding.
export {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

/** Build-only view of sticky sandbox ancestors, matching codexFixtureFilesystem.
 * Never selected by production flags/environment; credential metadata stays real.
 */
export const lstatSync: typeof fs.lstatSync = ((...args: Parameters<typeof fs.lstatSync>) => {
  const metadata = fs.lstatSync(...args);
  if (!metadata || process.platform !== "linux" || typeof args[0] !== "string") return metadata;
  const home = process.env.HOME;
  if (!home) throw new Error("Fixture HOME missing");
  const sandbox = dirname(fs.realpathSync(home));
  const stat = fs.lstatSync(sandbox);
  if (
    !basename(sandbox).startsWith(".revu-test-") ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o777) !== 0o700
  )
    throw new Error("Expected private preload sandbox");
  for (let current = dirname(sandbox); ; current = dirname(current)) {
    if (
      current === args[0] &&
      metadata.isDirectory() &&
      metadata.uid === 0 &&
      Number(metadata.mode) & 0o1000 &&
      Number(metadata.mode) & 0o022
    )
      return Object.assign(Object.create(Object.getPrototypeOf(metadata)), metadata, {
        mode: typeof metadata.mode === "bigint" ? metadata.mode & ~0o022n : metadata.mode & ~0o022,
      });
    if (dirname(current) === current) break;
  }
  return metadata;
}) as typeof fs.lstatSync;
