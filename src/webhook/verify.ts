import { createHmac, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { expandPath } from "../path.ts";

/** The CLI maps this startup refusal to exit 2; never include file contents or causes. */
export class WebhookSecretError extends Error {
  readonly exitCode = 2;
  constructor() {
    super("webhook secret_file must be a readable, private, non-empty regular file (not a symlink)");
    this.name = "WebhookSecretError";
  }
}

/** Load only the host-configured file, without following a final-component symlink. */
export async function loadWebhookSecret(secretFile: string): Promise<string> {
  try {
    const path = expandPath(secretFile);
    const before = await lstat(path);
    if (!before.isFile() || before.isSymbolicLink()) throw new WebhookSecretError();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.dev !== before.dev ||
        stat.ino !== before.ino ||
        (stat.mode & 0o077) !== 0 ||
        (stat.mode & 0o400) === 0
      )
        throw new WebhookSecretError();
      const secret = (await file.readFile("utf8")).replace(/[\r\n]+$/, "");
      if (!secret.trim()) throw new WebhookSecretError();
      return secret;
    } finally {
      await file.close();
    }
  } catch {
    throw new WebhookSecretError();
  }
}

/** Authenticate original bytes, never a parsed or reserialized payload. */
export function verifyWebhookSignature(
  body: Uint8Array,
  signature: string | null | undefined,
  secret: string,
): boolean {
  if (typeof signature !== "string" || !/^sha256=[0-9a-fA-F]{64}$/.test(signature)) return false;
  const supplied = Buffer.from(signature.slice(7), "hex");
  const expected = createHmac("sha256", secret).update(body).digest();
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
