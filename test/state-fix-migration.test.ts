import { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoverCommandDelivery } from "../src/feedback/command-executor.ts";
import { StateDb } from "../src/state/db.ts";
import type { PrInfo, VcsProvider } from "../src/vcs/provider.ts";
import { compositePhase } from "../src/webhook/lifecycle.ts";
import { checkedBotReply } from "./helpers/webhook-worker/gh-responses.ts";

afterEach(() => setSystemTime());

const key = { repo: "owner/repo", pr: 1, comment_id: "42" };
const at = "2026-10-31T12:00:00.000Z";
const stale = "2026-10-31T11:49:00.000Z";
const branch = "revu/fix/1/legacy";
const commit = "c".repeat(40);

for (const hasDispatchColumn of [false, true]) {
  for (const refStatus of ["exists", "created"] as const) {
    test(`legacy fix publication migration reconciles ${refStatus} ref, dispatch column ${hasDispatchColumn}`, async () => {
      setSystemTime(new Date(at));
      const dir = await mkdtemp(join(tmpdir(), "revu-fix-migration-"));
      const path = join(dir, "state.db");
      let state: StateDb | undefined;
      try {
        state = await StateDb.open(path);
        state.close();
        state = undefined;
        const raw = new Database(path);
        try {
          if (!hasDispatchColumn) raw.exec("ALTER TABLE pr_commands DROP COLUMN dispatched_at");
          // Keep the current user_version: column presence, not version, gates migration.
          raw.run("INSERT INTO prs(repo, number, updated_at) VALUES (?, ?, ?)", [key.repo, key.pr, stale]);
          for (const [commentId, fixBranch, fixCommit, claimedAt] of [
            ["42", branch, commit, stale],
            ["43", null, null, stale],
            ["44", branch, null, stale],
            ["45", null, commit, stale],
            ["46", branch, commit, null],
          ] as const) {
            raw.run(
              "INSERT INTO pr_commands(repo, pr, comment_id, command, actor, target_head, body_digest, created_at, updated_at, status, claim_token, claimed_at, fix_branch, fix_commit) VALUES (?, ?, ?, 'fix', 'member', ?, ?, ?, ?, 'claimed', 'legacy-token', ?, ?, ?)",
              [
                key.repo,
                key.pr,
                commentId,
                "a".repeat(40),
                "b".repeat(64),
                stale,
                stale,
                claimedAt,
                fixBranch,
                fixCommit,
              ],
            );
          }
          raw.run("UPDATE pr_commands SET updated_at = ? WHERE comment_id = '42'", [at]);
          raw.run("UPDATE pr_commands SET status = 'completed', claim_token = NULL WHERE comment_id = '46'");
          // Existing dispatch evidence must never be rewritten by the backfill.
          if (hasDispatchColumn)
            raw.run("UPDATE pr_commands SET dispatched_at = ? WHERE comment_id = '46'", [
              "2026-10-31T11:48:00.000Z",
            ]);
        } finally {
          raw.close();
        }
        state = await StateDb.open(path);
        const migrated = state.getPrCommand(key);
        expect(state.getPrCommand({ ...key, comment_id: "46" })?.dispatched_at).toBe(
          hasDispatchColumn ? "2026-10-31T11:48:00.000Z" : stale,
        );
        for (const comment_id of ["43", "44", "45"])
          expect(state.getPrCommand({ ...key, comment_id })?.dispatched_at).toBeNull();
        state.close();
        state = await StateDb.open(path);
        expect(state.getPrCommand(key)).toEqual(migrated);
        const recoveredState = state;
        const publications: unknown[] = [];
        await recoverCommandDelivery({
          post: true,
          state,
          now: () => Date.parse(at),
          expectedBotLogin: "revu[bot]",
          ref: { repo: key.repo, number: key.pr } as PrInfo,
          acquireReviewLease: () => true,
          review: async () => {
            throw new Error("Migration recovery must not replay execution");
          },
          vcs: {
            createRef: async (repo: string, actualBranch: string, sha: string) => {
              publications.push({ repo, branch: actualBranch, sha });
              expect(recoveredState.getCommandEffect({ ...key, effect: "fix-ref" })).toMatchObject({
                attempts: 1,
                next_at: "2026-10-31T12:01:00.000Z",
              });
              return { status: refStatus, sha };
            },
            postIssueComment: async (_ref: PrInfo, body: string) => checkedBotReply("reply", body, at),
            listIssueCommentReactions: async () => [],
            addIssueCommentReaction: async () => ({ id: "ack" }),
          } as unknown as VcsProvider,
        });
        expect(state.getPrCommand(key)).toMatchObject({
          status: "completed",
          claim_token: null,
          dispatched_at: stale,
        });
        expect(publications).toEqual([{ repo: key.repo, branch, sha: commit }]);
        expect(state.getPrCommand({ ...key, comment_id: "43" })?.dispatched_at).toBeNull();
        expect(migrated?.dispatched_at).toBe(stale);
        expect(compositePhase(null, migrated)).toBe("dispatched");
      } finally {
        state?.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
}
