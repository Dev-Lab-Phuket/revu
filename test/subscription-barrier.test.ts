import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { CodexCredentialStore } from "../src/runner/codex-credentials.ts";
import { SubscriptionCoordinator } from "../src/state/subscription.ts";
import { readSubscriptionBarrier, writeSubscriptionBarrier } from "../src/state/subscription-barrier.ts";
import { codexFixture } from "./helpers/codex-fixture.ts";

const roots: string[] = [];
function fixture() {
  const home = codexFixture("revu-sub-barrier-");
  roots.push(home);
  const store = new CodexCredentialStore({
    home,
    authFile: join(home, "private", "auth.json"),
    repositoryRoots: [],
    context: { kind: "owner-local" },
  });
  store.prepare(true);
  return { store, path: `${store.path}.subscription-slot-0-barrier.lock` };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("refusal snapshots are private, atomic and retired without unlinking authoritative storage", () => {
  const { store, path } = fixture();
  expect(readSubscriptionBarrier(store, 0)).toBeNull();
  const reset = Date.now() + 3600000;
  writeSubscriptionBarrier(store, 0, reset);
  expect(readSubscriptionBarrier(store, 0)).toBe(reset);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(path).nlink).toBe(1);
  expect(readFileSync(path, "utf8")).toBe(JSON.stringify({ version: 1, resetsAt: reset }));
  writeSubscriptionBarrier(store, 0, null);
  expect(readSubscriptionBarrier(store, 0)).toBeNull();
  expect(statSync(path).size).toBeGreaterThan(0);
  expect(readdirSync(join(path, "..")).filter((name) => name.includes(".init-"))).toEqual([]);
});

for (const failure of ["corrupt", "oversized", "unsafe", "symlink", "hardlink"] as const)
  test(`${failure} refusal storage fails closed before request dispatch`, async () => {
    const { store, path } = fixture();
    writeSubscriptionBarrier(store, 0, Date.now() + 3600000);
    if (failure === "corrupt") writeFileSync(path, '{"version":1,"resetsAt":"invalid"}');
    if (failure === "oversized") writeFileSync(path, "x".repeat(257));
    if (failure === "unsafe") chmodSync(path, 0o644);
    if (failure === "hardlink") linkSync(path, `${path}.alias.lock`);
    if (failure === "symlink") {
      const target = `${path}.target.lock`;
      writeFileSync(target, readFileSync(path), { mode: 0o600 });
      rmSync(path);
      symlinkSync(target, path);
    }
    let dispatched = false;
    await expect(
      new SubscriptionCoordinator(store).withRequest(() => {
        dispatched = true;
      }),
    ).rejects.toThrow();
    expect(dispatched).toBe(false);
  });
