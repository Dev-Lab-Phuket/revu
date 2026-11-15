import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { StateDb } from "../src/state/db.ts";

const key = { repo: "owner/repo", pr: 1, comment_id: "42" };
const at = "2026-10-31T12:00:00.000Z";
const branch = "revu/fix/1/receipt";
const commit = "c".repeat(40);

for (const scenario of ["owner", "token", "publication", "fresh", "delegated", "valid"] as const) {
  test(`fix-ref recovery CAS validates ${scenario}`, async () => {
    const state = await StateDb.open(":memory:");
    const raw = (state as unknown as { db: Database }).db;
    try {
      state.claimPrCommand({
        ...key,
        command: "fix",
        actor: "member",
        target_head: "a".repeat(40),
        body_digest: "b".repeat(64),
        created_at: at,
        claim_token: "token",
      });
      expect(
        state.markPrCommandDispatched({
          prepared_head: "a".repeat(40),
          ...key,
          claim_token: "token",
          now: at,
        }),
      ).toBe(true);
      state.recordPrCommandFixPublication({
        ...key,
        claim_token: "token",
        fix_branch: branch,
        fix_commit: commit,
      });
      raw.run("UPDATE pr_commands SET claimed_at = ?", [
        scenario === "fresh" ? at : "2026-10-31T11:00:00.000Z",
      ]);
      state.acquireCommandEffects({ ...key, owner: "owner", at });
      if (scenario === "delegated") {
        const getWebhook = state.getCommandWebhook.bind(state);
        state.getCommandWebhook = (key) =>
          ({
            ...getWebhook(key),
            status: "superseded",
            acknowledged_at: null,
            dispatched_at: null,
            retry_phase: "authorization",
          }) as ReturnType<StateDb["getCommandWebhook"]>;
      }
      const input = {
        ...key,
        owner: scenario === "owner" ? "other" : "owner",
        claim_token: scenario === "token" ? "other" : "token",
        branch,
        commit: scenario === "publication" ? "d".repeat(40) : commit,
        at,
        staleBefore: "2026-10-31T11:50:00.000Z",
      };
      expect(state.preparePrCommandFixRecovery(input)).toBe(scenario === "valid" || scenario === "delegated");
      if (scenario !== "valid" && scenario !== "delegated") {
        expect(state.getCommandEffect({ ...key, effect: "fix-ref" })).toBeNull();
      } else {
        expect(state.getCommandEffect({ ...key, effect: "fix-ref" })).toMatchObject({
          attempts: 1,
          next_at: "2026-10-31T12:01:00.000Z",
        });
        expect(state.preparePrCommandFixRecovery(input)).toBe(false);
        expect(state.preparePrCommandFixRecovery({ ...input, at: "2026-10-31T12:01:00.000Z" })).toBe(true);
        expect(state.getCommandEffect({ ...key, effect: "fix-ref" })).toMatchObject({
          attempts: 2,
          next_at: "2026-10-31T12:06:00.000Z",
        });
        state.releaseCommandEffects({ ...key, owner: "owner" });
        expect(
          state.finishPrCommand({
            ...key,
            claim_token: "token",
            recovery_owner: "owner",
            status: "completed",
          }),
        ).toBe(false);
        expect(state.getPrCommand(key)?.status).toBe("claimed");
        state.acquireCommandEffects({ ...key, owner: "successor", at });
        expect(
          state.finishPrCommand({
            ...key,
            claim_token: "token",
            recovery_owner: "successor",
            status: "completed",
          }),
        ).toBe(true);
      }
    } finally {
      state.close();
    }
  });
}
