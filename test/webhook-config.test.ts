import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema, loadConfig } from "../src/config.ts";

test.each([
  ["/révu", "/r%C3%A9vu"],
  ["/hooks/../webhooks", "/webhooks"],
])("rejects noncanonical webhook path %s and suggests %s", (path, canonical) => {
  expect(() => ConfigSchema.parse({ webhook: { path } })).toThrow(
    `webhook.path must be canonical (did you mean ${canonical}?)`,
  );
});

test.each(["/a//b", "/github/webhooks", "/r%C3%A9vu"])(
  "accepts canonical webhook path %s without rewriting it",
  (path) => {
    expect(new URL(path, "http://localhost").pathname).toBe(path);
    expect(ConfigSchema.parse({ webhook: { path } }).webhook.path).toBe(path);
  },
);

test.each(["relative", "/hooks?query", "/hooks#fragment", "/hooks with spaces", "//["])(
  "rejects invalid webhook path %s",
  (path) => {
    expect(ConfigSchema.safeParse({ webhook: { path } }).success).toBe(false);
  },
);

test("omitted and empty webhook tables use deterministic prefault defaults", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-webhook-config-"));
  try {
    const path = join(dir, "config.toml");
    const defaults = {
      listen: "127.0.0.1:8787",
      path: "/github/webhooks",
      secret_file: "~/.config/revu/webhook-secret",
      max_body_bytes: 1048576,
      max_queue: 100,
      max_queue_per_pr: 10,
      max_command_age_hours: 24,
    };
    for (const contents of ["", "[webhook]\n"]) {
      await writeFile(path, contents);
      expect((await loadConfig(path)).webhook).toEqual(defaults);
    }
    for (const contents of ["execute = true", "max_queue = 0", 'path = "relative"', "max_body_bytes = 1.5"]) {
      await writeFile(path, `[webhook]\n${contents}\n`);
      await expect(loadConfig(path)).rejects.toThrow();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
