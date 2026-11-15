import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDb } from "../../../src/state/db.ts";
import type { WebhookDeliveryInput } from "../../../src/webhook/types.ts";
import { VirtualWebhookClock } from "./clock.ts";

export async function webhookWorkerFixture() {
  const dir = await mkdtemp(join(tmpdir(), "revu-worker-test-"));
  const state = await StateDb.open(join(dir, "state.db"));
  const clock = new VirtualWebhookClock();
  return {
    state,
    clock,
    env: { HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), REVU_STATE_PATH: join(dir, "state.db") },
    delivery(id: string, overrides: Partial<WebhookDeliveryInput> = {}) {
      const at = new Date(clock.now()).toISOString();
      const input: WebhookDeliveryInput = {
        delivery_id: id,
        comment_id: id,
        repo: "owner/repo",
        pr: 1,
        event: "issue_comment",
        actor: "owner",
        command: "review",
        body_digest: "a".repeat(64),
        created_at: at,
        received_at: at,
        ...overrides,
      };
      state.admitWebhookDelivery(input, { status: "pending_ack" });
      return input;
    },
    async close() {
      state.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Fires after an external effect, deliberately before its persistence call. */
export class CrashInjector {
  private points = new Set<"eyes-post" | "reply-post">();
  arm(point: "eyes-post" | "reply-post") {
    this.points.add(point);
  }
  after(point: "eyes-post" | "reply-post") {
    if (this.points.delete(point)) throw new Error(`injected crash after ${point}`);
  }
}

/** Distinguishes lazy construction from invocation and actual model dispatch. */
export function runnerProbe() {
  const counts = { constructed: 0, invoked: 0, dispatched: 0 };
  return {
    counts,
    construct() {
      counts.constructed++;
      return {
        async run(dispatch = true) {
          counts.invoked++;
          if (dispatch) counts.dispatched++;
          return [];
        },
      };
    },
  };
}
