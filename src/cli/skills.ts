import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import feedback from "../../skills/revu-feedback/SKILL.md" with { type: "text" };
import loop from "../../skills/revu-loop/SKILL.md" with { type: "text" };
import review from "../../skills/revu-review/SKILL.md" with { type: "text" };

export const SKILL_TARGETS = ["claude", "opencode", "codex", "universal"] as const;
const assets = { "revu-review": review, "revu-loop": loop, "revu-feedback": feedback };
const receiptName = ".revu-skill.json";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
type Snapshot = Awaited<ReturnType<typeof lstat>> | undefined;

async function snapshot(path: string): Promise<Snapshot> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
function regular(path: string, info: Snapshot) {
  if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1))
    throw new Error(`unsafe skill file: ${path}`);
}
async function directories(path: string, create: boolean): Promise<boolean> {
  const parent = dirname(path);
  if (parent !== path && !(await directories(parent, create))) return false;
  let info = await snapshot(path);
  if (!info && create) {
    try {
      await mkdir(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    info = await snapshot(path);
  }
  if (!info) return false;
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`unsafe skill directory: ${path}`);
  return true;
}
async function readSafe(path: string): Promise<string | undefined> {
  const info = await snapshot(path);
  regular(path, info);
  if (!info) return undefined;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const current = await file.stat();
    regular(path, current);
    if (current.dev !== info.dev || current.ino !== info.ino) throw new Error(`skill file changed: ${path}`);
    if (current.size > 128 * 1024) throw new Error(`skill file too large: ${path}`);
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}
async function unchanged(path: string, previous: Snapshot) {
  const current = await snapshot(path);
  regular(path, current);
  if (
    current?.dev !== previous?.dev ||
    current?.ino !== previous?.ino ||
    current?.mtimeMs !== previous?.mtimeMs ||
    current?.size !== previous?.size
  )
    throw new Error(`skill file changed: ${path}`);
}
async function writeSafe(path: string, text: string) {
  await directories(dirname(path), false);
  const previous = await snapshot(path);
  regular(path, previous);
  if (!previous) {
    const file = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await file.writeFile(text);
    } finally {
      await file.close();
    }
    return;
  }
  const temporary = join(dirname(path), `.revu-skill-${randomUUID()}.tmp`);
  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(text);
    await file.close();
    await directories(dirname(path), false);
    await unchanged(path, previous);
    await rename(temporary, path);
  } finally {
    await file.close();
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}
function receiptDigest(text: string | undefined, skill: string): string | undefined {
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`invalid Revu ownership receipt: ${skill}`);
  }
  const receipt = value as { owner?: unknown; version?: unknown; skill?: unknown; sha256?: unknown } | null;
  if (
    receipt?.owner !== "revu" ||
    receipt.version !== 1 ||
    receipt.skill !== skill ||
    typeof receipt.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(receipt.sha256)
  )
    throw new Error(`invalid Revu ownership receipt: ${skill}`);
  return receipt.sha256;
}
export function skillRoot(target: string, home = homedir()): string {
  if (!SKILL_TARGETS.includes(target as (typeof SKILL_TARGETS)[number]))
    throw new Error("--to must be claude|opencode|codex|universal");
  const base = resolve(home);
  if (dirname(base) === base) throw new Error("skill home must not be a filesystem root");
  return target === "claude"
    ? join(base, ".claude", "skills")
    : target === "opencode"
      ? join(base, ".config", "opencode", "skills")
      : join(base, ".agents", "skills");
}

/** Local assets only; no config, state, network, authentication or model execution. */
export async function runSkillsCommand(options: {
  action: "install" | "uninstall";
  to: string;
  force?: boolean;
  home?: string;
  stdout?: (text: string) => void;
}): Promise<void> {
  const home = await realpath(options.home ?? homedir());
  if (!(await lstat(home)).isDirectory()) throw new Error(`unsafe skill home: ${home}`);
  const root = skillRoot(options.to, home);
  const log = options.stdout ?? console.log;
  if (options.to === "codex" || options.to === "universal") log("codex and universal share ~/.agents/skills");
  if (options.action === "uninstall" && options.force) throw new Error("uninstall does not support --force");
  // Preflight all fixed destinations before changing files.
  const entries = [];
  await directories(root, false);
  for (const [name, text] of Object.entries(assets)) {
    const directory = join(root, name);
    const exists = await directories(directory, false);
    const path = join(directory, "SKILL.md");
    const receipt = join(directory, receiptName);
    const body = exists ? await readSafe(path) : undefined;
    const receiptText = exists ? await readSafe(receipt) : undefined;
    const owned = receiptDigest(receiptText, name);
    entries.push({ name, text, directory, exists, path, receipt, body, receiptText, owned });
  }
  for (const entry of entries) {
    if (options.action === "install") {
      if (entry.exists && !options.force) {
        log(`skipped existing ${entry.directory}`);
        continue;
      }
      await directories(entry.directory, true);
      if (
        (await readSafe(entry.path)) !== entry.body ||
        (await readSafe(entry.receipt)) !== entry.receiptText
      )
        throw new Error(`skill changed during installation: ${entry.directory}`);
      await writeSafe(entry.path, entry.text);
      await writeSafe(
        entry.receipt,
        `${JSON.stringify({ owner: "revu", version: 1, skill: entry.name, sha256: digest(entry.text) })}\n`,
      );
      log(`installed ${entry.path}`);
    } else {
      if (!entry.owned || entry.body === undefined || digest(entry.body) !== entry.owned) {
        log(`preserved modified, unmanaged or absent ${entry.directory}`);
        continue;
      }
      await directories(entry.directory, false);
      const fileInfo = await snapshot(entry.path);
      const receiptInfo = await snapshot(entry.receipt);
      if (
        (await readSafe(entry.path)) !== entry.body ||
        (await readSafe(entry.receipt)) !== entry.receiptText
      )
        throw new Error(`skill changed during uninstall: ${entry.directory}`);
      await unchanged(entry.path, fileInfo);
      await unlink(entry.path);
      await unchanged(entry.receipt, receiptInfo);
      await unlink(entry.receipt);
      await rmdir(entry.directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
      });
      log(`uninstalled ${entry.path}`);
    }
  }
}
