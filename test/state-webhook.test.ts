import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDb } from "../src/state/db.ts";
import { WEBHOOK_STATUSES, type WebhookDeliveryInput } from "../src/webhook/types.ts";
import { testChildEnv } from "./helpers/isolation.ts";

const dirs: string[] = [];
const handles: StateDb[] = [];
afterEach(async () => {
  for (const db of handles.splice(0)) db.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "revu-webhook-state-"));
  dirs.push(dir);
  const path = join(dir, "state.db");
  const state = await StateDb.open(path);
  handles.push(state);
  return { state, path };
}
const timestamp = "2026-10-01T00:00:00.000Z";
function delivery(id: string, pr = 1): WebhookDeliveryInput {
  return {
    delivery_id: id,
    event: "issue_comment",
    repo: "owner/repo",
    pr,
    comment_id: id,
    actor: "owner",
    body_digest: "a".repeat(64),
    command: "review",
    created_at: timestamp,
    received_at: timestamp,
  };
}

test("guarded migrations preserve rows and unrelated state; allowlisted metadata excludes secrets", async () => {
  const { state, path } = await fixture();
  const sentinel = "SENSITIVE_PAYLOAD_SECRET_SIGNATURE";
  state.admitWebhookDelivery({
    ...delivery("one"),
    raw_payload: sentinel,
    body: sentinel,
    signature: sentinel,
  } as WebhookDeliveryInput);
  const other = await StateDb.open(path);
  handles.push(other);
  expect(other.getWebhookDelivery("one")?.status).toBe("observed");
  expect(other.countNonterminalWebhookDeliveries()).toBe(0);
  const raw = new Database(path);
  expect(raw.query("SELECT COUNT(*) AS n FROM pr_commands").get()).toEqual({ n: 0 });
  raw.close();
  expect(JSON.stringify(other.listWebhookDeliveries())).not.toContain(sentinel);
  expect((await readFile(path)).includes(Buffer.from(sentinel))).toBe(false);
});

test("recent delivery listing uses its ordering index on fresh and existing databases", async () => {
  const { state, path } = await fixture();
  let raw = new Database(path);
  try {
    const listingPlan = () => {
      const statement = raw.prepare<{ detail: string }, number>(
        "EXPLAIN QUERY PLAN SELECT * FROM webhook_deliveries ORDER BY received_at DESC, delivery_id LIMIT ?",
      );
      try {
        return statement
          .all(20)
          .map((row) => row.detail)
          .join("\n");
      } finally {
        statement.finalize();
      }
    };
    expect(listingPlan()).toContain("USING INDEX webhook_deliveries_received_idx");
    expect(listingPlan()).not.toContain("TEMP B-TREE");

    for (let i = 24; i >= 0; i--) {
      state.admitWebhookDelivery(delivery(`delivery-${String(i).padStart(2, "0")}`));
    }
    state.admitWebhookDelivery({ ...delivery("newest"), received_at: "2026-10-02T00:00:00.000Z" });
    raw.exec("DROP INDEX webhook_deliveries_received_idx");
    raw.close();
    const reopened = await StateDb.open(path);
    handles.push(reopened);
    raw = new Database(path);
    expect(listingPlan()).toContain("USING INDEX webhook_deliveries_received_idx");
    expect(listingPlan()).not.toContain("TEMP B-TREE");
    expect(reopened.listWebhookDeliveries().map((row) => row.delivery_id)).toEqual([
      "newest",
      ...Array.from({ length: 19 }, (_, i) => `delivery-${String(i).padStart(2, "0")}`),
    ]);
    expect(reopened.listWebhookDeliveries({ limit: 1 })[0]?.delivery_id).toBe("newest");
  } finally {
    raw.close();
  }
});

test("duplicate detection precedes both caps and does not swallow database errors", async () => {
  const { state, path } = await fixture();
  expect(
    state.admitWebhookDelivery(delivery("one"), { status: "pending_ack", max_queue_per_pr: 1 }).status,
  ).toBe("inserted");
  expect(state.admitWebhookDelivery(delivery("one"), { max_queue: 1 }).status).toBe("duplicate");
  expect(state.admitWebhookDelivery(delivery("two"), { max_queue_per_pr: 1 })).toEqual({
    status: "full",
    scope: "pr",
  });
  expect(state.getWebhookDelivery("two")).toBeNull();
  expect(
    state.admitWebhookDelivery(delivery("three", 2), { status: "pending_ack", max_queue_per_pr: 1 }).status,
  ).toBe("inserted");
  expect(state.admitWebhookDelivery(delivery("four", 3), { max_queue: 2 })).toEqual({
    status: "full",
    scope: "global",
  });
  const raw = new Database(path);
  raw.exec(
    "CREATE TRIGGER fail_webhook BEFORE INSERT ON webhook_deliveries BEGIN SELECT RAISE(ABORT, 'write failed'); END",
  );
  expect(() => state.admitWebhookDelivery(delivery("failure", 3))).toThrow("write failed");
  expect(state.getWebhookDelivery("failure")).toBeNull();
  raw.close();
});

test("two connections serialize same-id and capped admission", async () => {
  const { state, path } = await fixture();
  const other = await StateDb.open(path);
  handles.push(other);
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      Promise.resolve().then(() =>
        (i % 2 ? state : other).admitWebhookDelivery(delivery(`id-${i % 4}`), {
          status: "pending_ack",
          max_queue: 2,
          max_queue_per_pr: 2,
        }),
      ),
    ),
  );
  expect(results.filter((r) => r.status === "inserted")).toHaveLength(2);
  expect(state.countNonterminalWebhookDeliveries()).toBe(2);
  expect(state.admitWebhookDelivery(delivery("id-0"), { max_queue: 1 }).status).toBe("duplicate");
});

test("independent processes cannot collectively exceed admission caps", async () => {
  const { state, path } = await fixture();
  const source = `import { StateDb } from ${JSON.stringify(new URL("../src/state/db.ts", import.meta.url).pathname)};
    const db = await StateDb.open(process.argv[1]);
    for (let i = 0; i < 12; i++) db.admitWebhookDelivery({
      delivery_id: i === 0 ? 'shared' : process.argv[2] + i, event: 'issue_comment', repo: 'owner/repo', pr: 1,
      comment_id: String(i), actor: 'owner', body_digest: 'a'.repeat(64), command: 'review',
      created_at: '${timestamp}', received_at: '${timestamp}'
    }, {status:'pending_ack', max_queue:3, max_queue_per_pr:3});
    db.close();`;
  const children = ["a", "b", "c"].map((prefix) =>
    Bun.spawn([process.execPath, "--eval", source, path, prefix], {
      env: testChildEnv(),
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  for (const child of children) {
    const error = await new Response(child.stderr).text();
    expect(await child.exited, error).toBe(0);
  }
  expect(state.countNonterminalWebhookDeliveries()).toBe(3);
  expect(state.listWebhookDeliveries().filter((row) => row.delivery_id === "shared")).toHaveLength(1);
});

test("default caps are ten per PR and one hundred globally", async () => {
  const { state } = await fixture();
  for (let i = 0; i < 100; i++) {
    expect(
      state.admitWebhookDelivery(delivery(`default-${i}`, Math.floor(i / 10) + 1), { status: "pending_ack" })
        .status,
    ).toBe("inserted");
    if (i === 9)
      expect(state.admitWebhookDelivery(delivery("per-pr-overflow"))).toEqual({
        status: "full",
        scope: "pr",
      });
  }
  expect(state.admitWebhookDelivery(delivery("global-overflow", 11))).toEqual({
    status: "full",
    scope: "global",
  });
  expect(state.getWebhookDelivery("per-pr-overflow")).toBeNull();
});

test("one lifecycle classification controls counts and strict 30-day retention", async () => {
  const { state, path } = await fixture();
  const raw = new Database(path);
  raw.exec("CREATE TABLE unrelated (value TEXT); INSERT INTO unrelated VALUES ('keep')");
  for (const status of WEBHOOK_STATUSES) {
    state.admitWebhookDelivery(delivery(status));
    raw.run("UPDATE webhook_deliveries SET status = ? WHERE delivery_id = ?", [status, status]);
  }
  expect(state.countNonterminalWebhookDeliveries()).toBe(4);
  expect(state.webhookDeliveryCounts().deferred).toBe(1);
  expect(state.listWebhookDeliveries({ status: "observed" })).toHaveLength(1);
  expect(state.pruneWebhookDeliveries("2026-10-31T00:00:00.000Z")).toBe(0);
  expect(state.pruneWebhookDeliveries("2026-10-31T00:00:00.001Z")).toBe(6);
  expect(state.listWebhookDeliveries()).toHaveLength(4);
  expect(raw.query("SELECT value FROM unrelated").get()).toEqual({ value: "keep" });
  raw.close();
});

test("cancellation is exact-scope and never changes observations or running work", async () => {
  const { state } = await fixture();
  state.admitWebhookDelivery(delivery("queued"), { status: "pending_ack" });
  state.admitWebhookDelivery(delivery("observed"));
  expect(state.cancelQueuedWebhookDeliveries({ repo: "owner/other", pr: 1, comment_id: "queued" })).toBe(0);
  expect(state.cancelQueuedWebhookDeliveries({ repo: "owner/repo", pr: 2, comment_id: "queued" })).toBe(0);
  expect(
    state.cancelQueuedWebhookDeliveries({ repo: "owner/repo", pr: 1, comment_id: "queued", now: timestamp }),
  ).toBe(1);
  expect(state.cancelQueuedWebhookDeliveries({ repo: "owner/repo", pr: 1, comment_id: "observed" })).toBe(0);
});

test("service leases expire after ten minutes and fence replaced owners", async () => {
  const { state } = await fixture();
  const key = { name: "webhook-worker", owner: "a" };
  expect(state.acquireServiceLease({ ...key, now: timestamp })).toBe(true);
  expect(state.acquireServiceLease({ name: key.name, owner: "b", now: "2026-10-01T00:09:59.999Z" })).toBe(
    false,
  );
  expect(state.renewServiceLease({ ...key, now: "2026-10-01T00:01:00.000Z" })).toBe(true);
  expect(state.acquireServiceLease({ name: key.name, owner: "b", now: "2026-10-01T00:11:00.000Z" })).toBe(
    true,
  );
  expect(state.renewServiceLease({ ...key, now: "2026-10-01T00:12:00.000Z" })).toBe(false);
  expect(state.releaseServiceLease(key)).toBe(false);
  expect(state.releaseServiceLease({ name: key.name, owner: "b" })).toBe(true);
});
