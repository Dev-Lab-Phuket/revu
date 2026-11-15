import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { OAuthCredentials } from "@mariozechner/pi-ai/oauth";
import { prefix, record } from "./evidence.ts";

export function inventory() {
  return {
    credentials: "Explicit revu-owned file only; never Codex/pi files, env/repository tokens.",
    writes: "Disposable fixture; atomic helper only for explicit owner provisioning; no state/config writes.",
    egress:
      "Live SSE https://chatgpt.com/backend-api/codex/responses. Explicit --login/--refresh-once only: auth.openai.com OAuth plus loopback callback 127.0.0.1:1455; no implicit OAuth.",
    source: [
      `${prefix}providers/openai-codex-responses.js:20-24,81-94,139-182`,
      `${prefix}utils/oauth/openai-codex.js:20-26,73-145,212`,
    ],
    caveats:
      "SDK websocket caches avoided by SSE. maxTokens/maxRetries ignored for Codex; four hidden attempts reserved/call. No remote instruction fetch by probe; exact registry prompt checked by hook. Backend behavior/rotation require owner observation.",
  };
}
export function authPath(home = homedir()) {
  return join(home, ".config", "revu", "auth", "openai-codex.json");
}
async function checkParent(path: string, home: string) {
  if (resolve(path) !== resolve(authPath(home))) throw new Error("explicit revu-owned auth file required");
  let current = resolve(home);
  for (const part of [".config", "revu", "auth"]) {
    current = join(current, part);
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.mode & 0o022)
      throw new Error("unsafe auth directory");
    if (part === "auth" && (info.mode & 0o777) !== 0o700)
      throw new Error("unsafe auth directory; require owned 0700");
  }
}
export function validateAuth(value: unknown): OAuthCredentials {
  const auth = record(value);
  if (
    typeof auth.access !== "string" ||
    !auth.access ||
    typeof auth.refresh !== "string" ||
    !auth.refresh ||
    typeof auth.expires !== "number" ||
    !Number.isFinite(auth.expires)
  )
    throw new Error("invalid revu auth file");
  return { access: auth.access, refresh: auth.refresh, expires: auth.expires };
}
export async function readAuth(path: string, home = homedir()): Promise<OAuthCredentials> {
  await checkParent(path, home);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      (info.mode & 0o777) !== 0o600 ||
      info.uid !== process.getuid?.() ||
      info.size > 16_384
    )
      throw new Error("unsafe auth file; require owned 0600");
    const bytes = Buffer.alloc(16_385);
    const count = (await file.read(bytes, 0, bytes.length, 0)).bytesRead;
    if (count > 16_384) throw new Error("unsafe auth file");
    return validateAuth(JSON.parse(bytes.subarray(0, count).toString("utf8")));
  } catch {
    throw new Error("unsafe auth file or invalid credentials");
  } finally {
    await file.close();
  }
}
export async function atomicAuth(path: string, value: OAuthCredentials, home = homedir()) {
  if (resolve(path) !== resolve(authPath(home))) throw new Error("explicit revu-owned auth file required");
  const credentials = validateAuth(value);
  let current = resolve(home);
  for (const part of [".config", "revu", "auth"]) {
    current = join(current, part);
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw new Error("unsafe auth directory");
      return undefined;
    });
    if (
      info &&
      (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.mode & 0o022)
    )
      throw new Error("unsafe auth directory");
    if (!info) await mkdir(current, { mode: 0o700 });
  }
  await checkParent(path, home);
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw new Error("unsafe auth file");
    return undefined;
  });
  if (existing && (!existing.isFile() || existing.isSymbolicLink() || (existing.mode & 0o777) !== 0o600))
    throw new Error("unsafe auth file");
  const temporary = join(dirname(path), `.probe-${randomUUID()}`);
  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(JSON.stringify(credentials));
    await file.sync();
    await file.close();
    await rename(temporary, path);
    const directory = await open(dirname(path), constants.O_RDONLY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await file.close().catch(() => undefined);
    await rm(temporary, { force: true });
  }
}
