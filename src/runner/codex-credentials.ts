import { createHash, randomUUID } from "node:crypto";
import {
  type Stats,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { type CodexLockOptions, assertCodexAuthLock, withCodexAuthLock } from "./codex-auth-lock.ts";

export interface CodexCredentials {
  access: string;
  refresh: string;
  /** Epoch milliseconds, not seconds. */
  expires: number;
  accountId?: string;
}
/** Ephemeral version identity, never logged or used in model/cache signatures. */
export interface CodexCredentialSnapshot {
  readonly credentials: CodexCredentials;
  readonly generation: string;
}
/** Host-created policy only. Never populate from repository configuration or environment. */
export interface CodexCredentialPolicy {
  authFile: string;
  home: string;
  repositoryRoots: readonly string[];
  context: { kind: "owner-local" | "hosted" | "multi-user" | "on-behalf" };
}
export type CodexPersistenceStep = "write" | "file-sync" | "rename" | "directory-sync" | "unlink";
const MAX_BYTES = 16_384;
/** Safe inode lost its pathname to a concurrent atomic replacement or logout. */
class UnlinkedCodexCredentials extends Error {}

export function assertCodexOwnerLocal(context: CodexCredentialPolicy["context"]): void {
  if (context?.kind !== "owner-local")
    throw new Error(
      "Codex authentication requires host-owned owner-local execution; hosted, multi-user and on-behalf use is refused",
    );
}
export function validateCodexCredentials(value: unknown): CodexCredentials {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid Codex credentials; run revu auth login openai-codex");
  const auth = value as Record<string, unknown>;
  if (
    typeof auth.access !== "string" ||
    !auth.access.trim() ||
    typeof auth.refresh !== "string" ||
    !auth.refresh.trim() ||
    typeof auth.expires !== "number" ||
    !Number.isFinite(auth.expires) ||
    auth.expires < 0 ||
    (auth.accountId !== undefined &&
      (typeof auth.accountId !== "string" ||
        !auth.accountId.trim() ||
        auth.accountId.length > 256 ||
        Array.from(auth.accountId).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)))
  )
    throw new Error("Invalid Codex credentials; run revu auth login openai-codex");
  const credentials: CodexCredentials = { access: auth.access, refresh: auth.refresh, expires: auth.expires };
  if (typeof auth.accountId === "string") credentials.accountId = auth.accountId;
  if (Buffer.byteLength(JSON.stringify(credentials)) > MAX_BYTES)
    throw new Error("Codex credential file exceeds 16 KiB; run revu auth login openai-codex");
  return credentials;
}
function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}
function info(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Cannot inspect Codex auth storage; check directory access and ownership");
  }
}
function privateFile(stat: Stats, allowUnlinked = false): void {
  if (stat.isSymbolicLink())
    throw new Error("Codex auth storage refuses symlinks; choose an owned regular file");
  if (!stat.isFile() || (stat.nlink !== 1 && !(allowUnlinked && stat.nlink === 0)))
    throw new Error(
      "Codex auth storage requires an owned single-link regular file; remove hard links or choose a new private path",
    );
  if (stat.uid !== process.getuid?.())
    throw new Error("Codex auth storage must be owned by the current user; choose an owned private path");
  if ((stat.mode & 0o7777) !== 0o600)
    throw new Error("Codex auth storage requires mode 0600; chmod 600 the file after verifying ownership");
}

/** No credential discovery: the host supplies the sole path and execution policy. */
export class CodexCredentialStore {
  readonly path: string;
  readonly #repositories: readonly string[];
  readonly #fault: ((step: CodexPersistenceStep) => void) | undefined;
  constructor(policy: CodexCredentialPolicy, fault?: (step: CodexPersistenceStep) => void) {
    // This must precede even metadata access; unknown contexts fail closed.
    assertCodexOwnerLocal(policy.context);
    if (
      !isAbsolute(policy.authFile) ||
      !isAbsolute(policy.home) ||
      policy.repositoryRoots.some((root) => !isAbsolute(root))
    )
      throw new Error("Codex auth_file and host roots must be absolute host-trusted paths");
    this.path = resolve(policy.authFile);
    this.#repositories = Object.freeze(policy.repositoryRoots.map((root) => resolve(root)));
    const home = resolve(policy.home);
    const clients = [
      join(home, ".codex"),
      join(home, ".pi"),
      join(home, ".config", "codex"),
      join(home, ".config", "pi"),
    ];
    // Conservatively reserve case variants even on case-sensitive filesystems:
    // lexical spelling must never let a case-insensitive host reach another client.
    const foldedPath = this.path.toLowerCase();
    const parts = foldedPath.split(sep);
    if (within(foldedPath, join(home, ".config", "revu", "auth").toLowerCase()))
      throw new Error(
        "Codex auth_file must not use the unlocked G1 checker namespace; select a separate owner auth path",
      );
    if (
      clients.some((root) => within(foldedPath, root.toLowerCase())) ||
      parts.some((part) => part === ".codex" || part === ".pi")
    )
      throw new Error(
        "Codex auth_file must not use Codex/Pi client credential locations; select a revu-owned private path",
      );
    // All components are reserved, not just the basename: a credential store
    // must never replace/delete another store's coordinator or recovered temp.
    if (parts.some((part) => /\.lock(?:-(?:journal|wal|shm))?$/.test(part) || part.startsWith(".codex-tmp-")))
      throw new Error(
        "Codex auth_file uses a reserved lock, SQLite sidecar or temporary namespace; select a dedicated credential path",
      );
    if (this.#repositories.some((root) => within(foldedPath, root.toLowerCase())))
      throw new Error("Codex auth_file must be outside repository paths; select a host-owned private path");
    this.#fault = fault;
    Object.freeze(this);
  }
  /** Validate every ancestor before touching a credential or SQLite sidecar. */
  prepare(create: boolean): boolean {
    const directory = dirname(this.path);
    const root = parse(directory).root;
    let current = root;
    const parents: string[] = [];
    for (const part of ["", ...directory.slice(root.length).split(sep).filter(Boolean)]) {
      if (part) {
        parents.push(current);
        current = join(current, part);
      }
      let stat = info(current);
      if (!stat) {
        if (!create) return false;
        try {
          mkdirSync(current, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST")
            throw new Error("Cannot create private Codex auth directory; check parent access");
        }
        stat = info(current);
      }
      if (!stat || stat.isSymbolicLink())
        throw new Error("Codex auth directory refuses symlinks; choose a canonical private path");
      if (!stat.isDirectory() || (stat.uid !== process.getuid?.() && stat.uid !== 0))
        throw new Error(
          "Codex auth ancestors must be owned by the current user or root; choose a private path",
        );
      if (stat.mode & 0o022)
        throw new Error(
          "Codex auth ancestor is group/world writable; remove unsafe write access or choose a private path",
        );
      if (existsSync(join(current, ".git")))
        throw new Error("Codex auth_file must be outside repository paths; select a host-owned private path");
      if (current === directory && (stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700))
        throw new Error("Codex auth directory requires owned mode 0700; chmod 700 after verifying ownership");
    }
    if (create) {
      // Retry existing links too: mkdir may have survived an earlier failed sync.
      try {
        for (const parent of parents.reverse()) this.syncDirectory(parent, false);
      } catch {
        throw new Error("Cannot persist private Codex auth directory links; check parent access and retry");
      }
    }
    return true;
  }
  /** Reusable for the adjacent lock and all SQLite journal/WAL sidecars. */
  checkPrivateFile(path: string): Stats | undefined {
    if (dirname(path) !== dirname(this.path))
      throw new Error("Codex auth sidecar must be adjacent to credentials");
    const stat = info(path);
    if (stat) privateFile(stat);
    return stat;
  }
  private temporaryPrefix(): string {
    // The permanent coordinator survives credential deletion/atomic replacement.
    // Its filesystem identity coalesces aliases without case-folding distinct stores.
    // Metadata only: opening/closing it could release this process's SQLite locks.
    const lock = this.checkPrivateFile(`${this.path}.lock`);
    if (!lock) throw new Error("Codex auth recovery requires its private mutation lock");
    const identity = `${lock.dev}:${lock.ino}`;
    return `.codex-tmp-${createHash("sha256").update(identity).digest("hex")}-`;
  }
  /** Recover only this auth file's validated artifacts, under its mutation lock. */
  recoverLocked(ownership: object): void {
    assertCodexAuthLock(this, ownership);
    this.prepare(false);
    try {
      const prefix = this.temporaryPrefix();
      const artifacts = readdirSync(dirname(this.path))
        .filter(
          (name) =>
            name.startsWith(prefix) &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
              name.slice(prefix.length),
            ),
        )
        .map((name) => join(dirname(this.path), name));
      // Validate the whole set before removal; never follow or repair unsafe artifacts.
      for (const artifact of artifacts) this.checkPrivateFile(artifact);
      for (const artifact of artifacts) unlinkSync(artifact);
      // Covers retries after removal succeeded but its fsync failed.
      this.syncDirectory(dirname(this.path), false);
    } catch {
      throw new Error("Cannot recover private Codex credential temporary files; verify ownership and retry");
    }
  }
  read(): CodexCredentials | null {
    // Inspection is unlocked. Reopen the pathname, not the stale inode, at most twice.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return this.readSnapshot()?.credentials ?? null;
      } catch (error) {
        if (!(error instanceof UnlinkedCodexCredentials)) throw error;
      }
    }
    throw new Error("Codex auth storage changed during inspection; retry status");
  }
  /** Generation and credentials come from the same opened file, never separate path reads. */
  readSnapshot(options: { allowUnlinked?: boolean } = {}): CodexCredentialSnapshot | null {
    if (!this.prepare(false)) return null;
    if (!this.checkPrivateFile(this.path)) return null;
    let fd: number;
    try {
      fd = openSync(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      // A concurrent locked logout may unlink after the metadata check.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error("Cannot open Codex credentials safely; check private file access");
    }
    try {
      const stat = fstatSync(fd);
      // Validate all private metadata before recognizing the benign unlink race.
      // Strict snapshots still reject it; unlocked inspection retries the pathname.
      privateFile(stat, true);
      if (stat.nlink === 0 && !options.allowUnlinked)
        throw new UnlinkedCodexCredentials("Codex auth storage requires an owned single-link regular file");
      if (stat.size > MAX_BYTES)
        throw new Error("Codex credential file exceeds 16 KiB; run revu auth login openai-codex");
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      let count = 0;
      while (count < bytes.length) {
        const n = readSync(fd, bytes, count, bytes.length - count, count);
        if (!n) break;
        count += n;
      }
      if (count > MAX_BYTES)
        throw new Error("Codex credential file exceeds 16 KiB; run revu auth login openai-codex");
      let value: unknown;
      try {
        value = JSON.parse(bytes.subarray(0, count).toString("utf8"));
      } catch {
        throw new Error("Invalid Codex credentials; run revu auth login openai-codex");
      }
      const version = fstatSync(fd, { bigint: true });
      const generation = createHash("sha256")
        .update(`${version.dev}:${version.ino}:${version.birthtimeNs}:${version.ctimeNs}:${version.mtimeNs}:`)
        .update(bytes.subarray(0, count))
        .digest("hex");
      return Object.freeze({ credentials: Object.freeze(validateCodexCredentials(value)), generation });
    } finally {
      closeSync(fd);
    }
  }
  async write(value: CodexCredentials, options?: CodexLockOptions): Promise<void> {
    const credentials = validateCodexCredentials(value);
    await withCodexAuthLock(this, (locked) => locked.write(credentials), options);
  }
  async logout(options?: CodexLockOptions): Promise<void> {
    await withCodexAuthLock(this, (locked) => locked.logout(), options);
  }
  /** Internal lock-bound commit. Synchronous persistence cannot outlive ownership on abort. */
  writeLocked(value: CodexCredentials, ownership: object): void {
    assertCodexAuthLock(this, ownership);
    const body = JSON.stringify(validateCodexCredentials(value));
    this.prepare(false);
    this.checkPrivateFile(this.path);
    const temporary = join(dirname(this.path), `${this.temporaryPrefix()}${randomUUID()}`);
    let fd: number | undefined;
    let owned = false;
    try {
      fd = openSync(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      owned = true;
      // Refuse, rather than repair, restrictive umasks or unexpected new-file metadata.
      privateFile(fstatSync(fd));
      this.#fault?.("write");
      writeFileSync(fd, body);
      this.#fault?.("file-sync");
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      this.#fault?.("rename");
      renameSync(temporary, this.path);
      owned = false;
      this.syncDirectory();
    } catch {
      throw new Error(
        "Cannot persist Codex credentials durably; check private storage and re-login if needed",
      );
    } finally {
      this.cleanTemporary(temporary, fd, owned);
    }
  }
  private cleanTemporary(temporary: string, fd: number | undefined, owned: boolean): void {
    try {
      if (fd !== undefined) closeSync(fd);
      if (owned) {
        unlinkSync(temporary);
        this.syncDirectory(dirname(this.path), false);
      }
    } catch {
      throw new Error("Cannot clean private Codex credential temporary file durably; retry auth operation");
    }
  }
  logoutLocked(ownership: object): void {
    assertCodexAuthLock(this, ownership);
    this.prepare(false);
    const exists = this.checkPrivateFile(this.path);
    try {
      if (exists) {
        this.#fault?.("unlink");
        unlinkSync(this.path);
      }
      // Also fsync on a retry after an earlier unlink succeeded but fsync failed.
      this.syncDirectory();
    } catch {
      throw new Error("Cannot persist Codex logout durably; check private storage and retry logout");
    }
  }
  private syncDirectory(directory = dirname(this.path), injectFault = true): void {
    if (injectFault) this.#fault?.("directory-sync");
    const fd = openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}
