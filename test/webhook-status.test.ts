import { expect, test } from "bun:test";
import { runWebhookStatus } from "../src/cli/webhook.ts";
import { StateDb } from "../src/state/db.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";

const at = "2026-11-02T00:00:00.000Z";
const privateError = "INTERNAL_PRIVATE_DETAIL\n\r\t\u001b[31m\u0000provider credential path";

for (const [phase, reason] of [
  ["authorization", "authorization_retry"],
  ["execution", "execution_retry"],
  ["metadata", "pr_metadata_retry"],
  ["cleanup", "cleanup_retry"],
] as const) {
  for (const outputFormat of ["json", "text"] as const) {
    test(`deferred ${phase} ${outputFormat} status uses a lifecycle reason, never last_error`, async () => {
      const state = await StateDb.open(":memory:");
      try {
        state.admitWebhookDelivery(
          {
            delivery_id: "status-delivery",
            repo: "o/r",
            pr: 1,
            comment_id: "123",
            event: "issue_comment",
            actor: "owner",
            command: "review",
            body_digest: "a".repeat(64),
            created_at: at,
            received_at: at,
          },
          { status: "pending_ack" },
        );
        expect(state.acquireServiceLease({ name: "webhook-worker", owner: "owner", now: at })).toBe(true);
        let claimed = state.claimWebhookDelivery({
          delivery_id: "status-delivery",
          owner: "owner",
          lane: "ack",
          now: at,
        });
        expect(claimed).not.toBeNull();
        if (phase !== "authorization") {
          expect(
            state.transitionWebhookDelivery({
              ...webhookClaimFence(claimed),
              delivery_id: "status-delivery",
              owner: "owner",
              status: "queued",
              now: at,
            }),
          ).toBe(true);
          claimed = state.claimWebhookDelivery({
            delivery_id: "status-delivery",
            owner: "owner",
            lane: "execution",
            now: at,
          });
          expect(claimed).not.toBeNull();
        }
        const input = {
          ...webhookClaimFence(claimed),
          delivery_id: "status-delivery",
          owner: "owner",
          status: "deferred" as const,
          phase,
          now: at,
          error: privateError,
        };
        expect(state.transitionWebhookDelivery(input)).toBe(true);
        // Rejected callbacks cannot change the phase used by the status projection.
        expect(state.transitionWebhookDelivery({ ...input, phase: "cleanup" })).toBe(false);
        expect(state.getWebhookDelivery(input.delivery_id)).toMatchObject({
          retry_phase: phase,
          last_error: phase === "metadata" ? "PR_METADATA_UNAVAILABLE" : privateError,
        });
        const lines: string[] = [];
        const status = await runWebhookStatus({ state, outputFormat, stdout: (line) => lines.push(line) });
        const output = lines.join("\n");
        expect(output).not.toContain("INTERNAL_PRIVATE_DETAIL");
        expect(output).not.toContain("provider credential path");
        expect(output).not.toContain("\u001b");
        expect(output).not.toContain("\\u001b");
        expect(output).not.toContain("\u0000");
        expect(output).not.toContain("\\u0000");
        expect(status.deferred[0]?.reason).toBe(reason);
        if (outputFormat === "json") expect(JSON.parse(output)).toEqual(status);
        else expect(output).toContain(`reason=${reason}`);
      } finally {
        state.close();
      }
    });
  }
}
