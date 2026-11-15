import type { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { buildCommandHost } from "../src/cli/command-host.ts";
import { ConfigSchema } from "../src/config.ts";
import { deliverCommand } from "../src/feedback/command-delivery.ts";
import {
  type CommandExecutorOptions,
  processPrCommand,
  processPrCommands,
  recoverCommandDelivery,
} from "../src/feedback/command-executor.ts";
import { addCommandEyes } from "../src/feedback/command-reactions.ts";
import { StateDb } from "../src/state/db.ts";
import type { IssueComment, PrInfo, VcsProvider } from "../src/vcs/provider.ts";
import { leaseOwnership } from "../src/webhook/lifecycle.ts";
import { controlledWork } from "./helpers/webhook-worker/clock.ts";
import { checkedBotReply } from "./helpers/webhook-worker/gh-responses.ts";

const at = "2026-10-31T12:00:00.000Z";
const key = { repo: "owner/repo", pr: 1, comment_id: "42" };
const ref: PrInfo = {
  repo: key.repo,
  number: key.pr,
  head_sha: "a".repeat(40),
  base_sha: "b".repeat(40),
  head_ref: "work",
  base_ref: "main",
  author: "member",
};
afterEach(() => setSystemTime());

for (const result of ["reject", "throw"] as const) {
  test(`lease overlay latches ${result} before a throwing diagnostic`, () => {
    let calls = 0;
    let lost = 0;
    const owns = leaseOwnership(
      () => {
        calls++;
        if (result === "throw") throw new Error("busy");
        return false;
      },
      () => {
        lost++;
        throw new Error("diagnostic failed");
      },
    );
    expect(owns).not.toThrow();
    expect(owns()).toBe(false);
    expect(calls).toBe(1);
    expect(lost).toBe(1);
  });
}

for (const entry of ["single", "poll"] as const) {
  for (const failure of ["reject", "throw"] as const) {
    test(`${entry} claim loss during eyes listing fences the enclosing command after ${failure}`, async () => {
      setSystemTime(new Date(at));
      const state = await StateDb.open(":memory:");
      const entered = controlledWork();
      const resume = controlledWork();
      const timers = new Set<() => void>();
      const interval = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
        timers.add(callback);
        return { unref() {} } as ReturnType<typeof setInterval>;
      }) as typeof setInterval);
      const clear = spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
      let failing = false;
      const renewal = spyOn(state, "renewPrCommand");
      const original = StateDb.prototype.renewPrCommand;
      renewal.mockImplementation((input) => {
        if (failing) {
          if (failure === "throw") throw new Error("SQLite busy timeout");
          return false;
        }
        return original.call(state, input);
      });
      const comment: IssueComment = {
        id: key.comment_id,
        body: "@revu review",
        created_at: at,
        updated_at: at,
        author: { login: "member", type: "User" },
        author_association: "MEMBER",
      };
      const effects: string[] = [];
      let losses = 0;
      const opts: CommandExecutorOptions = {
        post: true,
        state,
        ref,
        expectedBotLogin: "revu[bot]",
        acquireReviewLease: () => true,
        onOwnershipLost: () => {
          losses++;
        },
        review: async () => {
          effects.push("review");
          return {};
        },
        vcs: {
          listIssueComments: async () => [comment],
          listIssueCommentReactions: async () => {
            entered.resolve();
            await resume.promise;
            return [];
          },
          addIssueCommentReaction: async () => {
            effects.push("reaction");
            return { id: "reaction" };
          },
          postIssueComment: async (_ref: PrInfo, body: string) => {
            effects.push("reply");
            return checkedBotReply("reply", body, at);
          },
        } as unknown as VcsProvider,
      };
      if (entry === "poll")
        state.initializeCommandCutoff({
          repo: key.repo,
          number: key.pr,
          since: "2026-10-31T11:00:00.000Z",
          since_id: "0",
          after_id: "0",
        });
      const work = entry === "poll" ? processPrCommands(opts) : processPrCommand(opts, comment);
      try {
        await entered.promise;
        expect(timers.size).toBeGreaterThan(0);
        failing = true;
        for (const tick of timers) expect(tick).not.toThrow();
        failing = false;
        for (const tick of timers) expect(tick).not.toThrow();
        resume.resolve();
        expect(await work).toMatchObject({ reviewRan: false, dispatch: "lost" });
        expect(losses).toBe(1);
        if (entry === "poll")
          expect(state.getPrState(key.repo, key.pr)?.commands_since).toBe("2026-10-31T11:00:00.000Z");
        expect(effects).toEqual([]);
        expect(state.getPrCommand(key)?.status).toBe("claimed");
        expect(state.getPrCommand(key)?.dispatched_at).toBeNull();
        expect(state.getPrCommandReaction({ ...key, content: "eyes" })?.added_at).toBeNull();
        expect(state.getCommandEffect({ ...key, effect: "eyes-add" })?.next_at).toBe(
          "2026-10-31T12:01:00.000Z",
        );
      } finally {
        failing = false;
        resume.resolve();
        await work;
        renewal.mockRestore();
        interval.mockRestore();
        clear.mockRestore();
        state.close();
      }
    });
  }
}

for (const lane of ["reaction", "reaction-parent", "delivery", "recovery", "command", "review"] as const) {
  test(`${lane} heartbeat catches renewal errors and permanently loses ownership`, async () => {
    setSystemTime(new Date(at));
    const state = await StateDb.open(":memory:");
    const entered = controlledWork();
    const resume = controlledWork();
    const timers = new Set<() => void>();
    const interval = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
      timers.add(callback);
      return { unref() {} } as ReturnType<typeof setInterval>;
    }) as typeof setInterval);
    const clear = spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
    let fail = false;
    let effects = 0;
    let commandLost = false;
    let host: ReturnType<typeof buildCommandHost> | undefined;
    const wait = async () => {
      entered.resolve();
      await resume.promise;
    };
    const opts: CommandExecutorOptions = {
      post: true,
      state,
      ref,
      expectedBotLogin: "revu[bot]",
      acquireReviewLease: () => true,
      onOwnershipLost: () => {
        commandLost = true;
      },
      ownsCommand: () => {
        if (fail && lane === "reaction-parent") throw new Error("busy parent lease");
        return true;
      },
      review: async () => {
        await wait();
        return {};
      },
      vcs: {
        listIssueCommentReactions: async () => {
          if (lane.startsWith("reaction")) await wait();
          return [];
        },
        addIssueCommentReaction: async () => {
          effects++;
          return { id: "reaction" };
        },
        postIssueComment: async (_ref: PrInfo, body: string) => {
          await wait();
          return checkedBotReply("reply", body, at);
        },
        createRef: async () => {
          await wait();
          return { status: "created", sha: "c".repeat(40) };
        },
      } as unknown as VcsProvider,
    };
    const renewal =
      lane === "delivery"
        ? "renewPrCommandDelivery"
        : lane === "command"
          ? "renewPrCommand"
          : lane === "review"
            ? "renewPrReviewLease"
            : "renewCommandEffects";
    const original = state[renewal].bind(state);
    Object.assign(state, {
      [renewal]: (...args: unknown[]) => {
        if (fail) throw new Error("SQLite busy timeout");
        return Reflect.apply(original, state, args);
      },
    });
    let work: Promise<unknown> | undefined;
    try {
      if (!lane.startsWith("reaction") && lane !== "review" && lane !== "command") {
        expect(
          state.claimPrCommand({
            ...key,
            command: "fix",
            actor: "member",
            target_head: ref.head_sha,
            body_digest: "b".repeat(64),
            created_at: at,
            claim_token: "claim",
          }),
        ).toBe(true);
        if (lane === "delivery") {
          expect(
            state.finishPrCommand({ ...key, claim_token: "claim", status: "completed", reply: "Done." }),
          ).toBe(true);
        } else {
          expect(
            state.markPrCommandDispatched({
              prepared_head: "a".repeat(40),
              ...key,
              claim_token: "claim",
              now: at,
            }),
          ).toBe(true);
          expect(
            state.recordPrCommandFixPublication({
              ...key,
              claim_token: "claim",
              fix_branch: "revu/fix/1/test",
              fix_commit: "c".repeat(40),
            }),
          ).toBe(true);
          (state as unknown as { db: Database }).db.run("UPDATE pr_commands SET claimed_at = ?", [
            "2026-10-31T11:49:00.000Z",
          ]);
        }
      }
      if (lane.startsWith("reaction"))
        work = addCommandEyes(opts, key.comment_id, opts.ownsCommand ?? (() => true));
      else if (lane === "delivery") work = deliverCommand(opts, key.comment_id);
      else if (lane === "recovery") work = recoverCommandDelivery(opts);
      else if (lane === "command")
        work = processPrCommand(opts, {
          id: key.comment_id,
          body: "@revu review",
          created_at: at,
          updated_at: at,
          author: { login: "member", type: "User" },
          author_association: "MEMBER",
        } as IssueComment);
      else {
        const config = ConfigSchema.parse({ repos: [{ path: ".", post: true }] });
        const repo = config.repos[0];
        if (!repo) throw new Error("missing repo");
        host = buildCommandHost({ config, repo, repoPath: ".", pr: ref, provider: opts.vcs, state });
        expect(await host.opts.acquireReviewLease()).toBe(true);
        entered.resolve();
      }
      await entered.promise;
      fail = true;
      expect(timers.size).toBeGreaterThan(0);
      for (const tick of timers) expect(tick).not.toThrow();
      // A later successful DB call must not resurrect this callback's authority.
      fail = false;
      for (const tick of timers) expect(tick).not.toThrow();
      resume.resolve();
      const result = await work;
      if (lane.startsWith("reaction")) {
        expect(effects).toBe(0);
        expect(state.getPrCommandReaction({ ...key, content: "eyes" })?.added_at).toBeNull();
        expect(state.getCommandEffect({ ...key, effect: "eyes-add" })?.next_at).toBe(
          "2026-10-31T12:01:00.000Z",
        );
      } else if (lane === "review") {
        expect(host?.reviewSignal.aborted).toBe(true);
        expect(host?.opts.ownsCommand?.()).toBe(false);
        expect(await host?.opts.acquireReviewLease()).toBe(false);
      } else if (lane === "command") {
        expect(commandLost).toBe(true);
        expect(result).toMatchObject({ dispatch: "lost" });
        expect(state.getPrCommand(key)?.status).toBe("claimed");
      } else if (lane === "recovery") {
        expect(state.getPrCommand(key)?.status).toBe("claimed");
        expect(state.getCommandEffect({ ...key, effect: "fix-ref" })?.next_at).toBe(
          "2026-10-31T12:01:00.000Z",
        );
      } else {
        expect(state.getPrCommand(key)?.reply_posted_at).toBeNull();
        expect(state.getPrCommand(key)?.next_delivery_at).toBe("2026-10-31T12:01:00.000Z");
      }
    } finally {
      fail = false;
      resume.resolve();
      await work;
      host?.release();
      interval.mockRestore();
      clear.mockRestore();
      state.close();
    }
  });
}
