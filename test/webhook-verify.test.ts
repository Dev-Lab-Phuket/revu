import { afterEach, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import * as fs from "node:fs/promises";
import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebhookSecretError, loadWebhookSecret, verifyWebhookSignature } from "../src/webhook/verify.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function fixture(mode = 0o600, body = "private-test-secret\n") {
  const dir = await mkdtemp(join(tmpdir(), "revu-webhook-secret-"));
  dirs.push(dir);
  const path = join(dir, "secret");
  await writeFile(path, body, { mode });
  await chmod(path, mode);
  return { dir, path };
}
for (const mode of [0o600, 0o400])
  test(`loads owner-readable secret ${mode.toString(8)}`, async () => {
    const { path } = await fixture(mode);
    expect(await loadWebhookSecret(path)).toBe("private-test-secret");
  });
for (const mode of [
  0o640,
  0o604,
  0o644,
  0o666,
  ...[0o040, 0o020, 0o010, 0o004, 0o002, 0o001].map((bit) => 0o600 | bit),
]) {
  test(`rejects group/other permission mask ${mode.toString(8)}`, async () => {
    const { path } = await fixture(mode);
    await expect(loadWebhookSecret(path)).rejects.toBeInstanceOf(WebhookSecretError);
  });
}
test("refuses unreadable file separately from private permission mask", async () => {
  const { path } = await fixture(0o200);
  await expect(loadWebhookSecret(path)).rejects.toMatchObject({ exitCode: 2 });
});
for (const body of ["", "\n", "\r\n\n", "  \n"])
  test(`rejects empty trimmed secret ${JSON.stringify(body)}`, async () => {
    const { path } = await fixture(0o600, body);
    await expect(loadWebhookSecret(path)).rejects.toMatchObject({ exitCode: 2 });
  });
test("refuses missing, directory and symlink paths with sanitized diagnostics", async () => {
  const { dir, path } = await fixture();
  const link = join(dir, "link");
  await symlink(path, link);
  for (const candidate of [join(dir, "absent"), dir, link]) {
    try {
      await loadWebhookSecret(candidate);
      throw new Error("unexpected success");
    } catch (error) {
      expect(error).toBeInstanceOf(WebhookSecretError);
      expect(String(error)).not.toContain("private-test-secret");
    }
  }
});
for (const replacement of ["symlink", "regular file"] as const)
  test(`rejects ${replacement} replacement between lstat and open with sanitized diagnostics`, async () => {
    const { dir, path } = await fixture();
    const target = join(dir, "replacement-secret");
    await writeFile(target, "replacement-secret-content\n", { mode: 0o600 });
    const originalOpen = fs.open;
    let replaced = false;
    let opened = false;
    const openSpy = spyOn(fs, "open").mockImplementation(async (...args) => {
      if (args[0] === path) {
        // The loader has already captured the original file's lstat identity.
        await rename(path, join(dir, "original-secret"));
        if (replacement === "symlink") await symlink(target, path);
        else await rename(target, path);
        replaced = true;
      }
      const file = await originalOpen(...args);
      opened = true;
      return file;
    });
    try {
      const result = await loadWebhookSecret(path).then(
        (secret) => secret,
        (error: unknown) => error,
      );
      expect(replaced).toBe(true);
      // Symlinks fail at O_NOFOLLOW; regular replacements reach the descriptor identity check.
      expect(opened).toBe(replacement === "regular file");
      expect(result).toBeInstanceOf(WebhookSecretError);
      expect(result).toMatchObject({
        exitCode: 2,
        message: "webhook secret_file must be a readable, private, non-empty regular file (not a symlink)",
      });
      expect(String(result)).not.toContain(dir);
      expect(String(result)).not.toContain("private-test-secret");
      expect(String(result)).not.toContain("replacement-secret-content");
      expect(result).not.toHaveProperty("cause");
    } finally {
      openSpy.mockRestore();
    }
  });
test("expands home-relative path without a different secret source", async () => {
  const home = process.env.HOME;
  if (!home) throw new Error("missing sandbox HOME");
  const dir = await mkdtemp(join(home, "revu-webhook-secret-"));
  dirs.push(dir);
  await mkdir(join(dir, "nested"));
  await writeFile(join(dir, "nested", "secret"), "home-secret\r\n", { mode: 0o600 });
  expect(await loadWebhookSecret(`~/${dir.slice(home.length + 1)}/nested/secret`)).toBe("home-secret");
});
test("GitHub documented HMAC-SHA256 vector", () => {
  expect(
    verifyWebhookSignature(
      Buffer.from("Hello, World!"),
      "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
      "It's a Secret to Everybody",
    ),
  ).toBe(true);
});
test("authenticates original binary bytes and rejects tampering", () => {
  const bytes = new Uint8Array([0, 255, 13, 10, 128]);
  const signature = `sha256=${createHmac("sha256", "test").update(bytes).digest("hex")}`;
  expect(verifyWebhookSignature(bytes, signature, "test")).toBe(true);
  expect(verifyWebhookSignature(new Uint8Array([0, 255, 10, 128]), signature, "test")).toBe(false);
  expect(verifyWebhookSignature(bytes, signature, "wrong")).toBe(false);
  for (const bad of [
    null,
    undefined,
    "",
    signature.slice(7),
    `sha1=${"a".repeat(64)}`,
    "sha256=xx",
    `sha256=${"a".repeat(62)}`,
    `sha256=${"a".repeat(66)}`,
    `sha256=${"g".repeat(64)}`,
    `${signature}\n`,
  ]) {
    expect(verifyWebhookSignature(bytes, bad, "test")).toBe(false);
  }
});
