import { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config.ts";
import { deliverCommand, markedCommandReply } from "../src/feedback/command-delivery.ts";
import {
  type CommandExecutorOptions,
  processPrCommand,
  processPrCommands,
} from "../src/feedback/command-executor.ts";
import { completeCommandReactions } from "../src/feedback/command-reactions.ts";
import { runFeedback } from "../src/feedback/threads.ts";
import { StateDb } from "../src/state/db.ts";
import type { IssueComment, PrInfo, ReviewThread, VcsProvider } from "../src/vcs/provider.ts";
import { startWebhookService } from "../src/webhook/service.ts";
import { VirtualWebhookClock } from "./helpers/webhook-worker/clock.ts";

const bot = "revu[bot]";
const ref: PrInfo = {
  repo: "acceptance/lifecycle",
  number: 7,
  base_sha: "a".repeat(40),
  head_sha: "b".repeat(40),
  base_ref: "main",
  head_ref: "feature",
  author: "member",
};
const key = { repo: ref.repo, pr: ref.number, comment_id: "42" };
const eyesKey = { ...key, content: "eyes" as const };
const resources: { state: StateDb; dir: string }[] = [];

afterEach(async () => {
  setSystemTime();
  for (const resource of resources.splice(0)) {
    resource.state.close();
    await rm(resource.dir, { recursive: true, force: true });
  }
});

function comment(id: string, body: string, login = "member"): IssueComment {
  return {
    id,
    body,
    author: { login, type: login === bot ? "Bot" : "User" },
    author_association: "MEMBER",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

/** All remote effects are in-memory; unexpected provider calls fail closed. */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "revu-command-lifecycle-"));
  const path = join(dir, "state.db");
  const resource = { dir, state: await StateDb.open(path) };
  resources.push(resource);
  const source = comment(key.comment_id, "@revu review");
  const trace: string[] = [];
  const comments = [source];
  const reactions = new Map<string, { id: string; user: { login: string }; content: string }>();
  let clock = Date.now();
  setSystemTime(clock);
  let executions = 0;
  let posts = 0;
  let replyFailures = 0;
  let missingId = false;
  let deletionMissing = false;
  let threads: ReviewThread[] = [];
  const requireDelivery = () => {
    expect(resource.state.getPrCommand(key)?.reply_posted_at).toBeTruthy();
    trace.push("delivery-confirmed");
  };
  const methods: Partial<VcsProvider> = {
    name: "offline-lifecycle",
    prInfo: async () => ref,
    currentUser: async () => bot,
    collaboratorPermission: async () => "write",
    listThreads: async () => ({ status: "ok", threads, notes: [] }),
    listIssueComments: async () => {
      trace.push("comments:list");
      return [...comments];
    },
    postIssueComment: async (_ref, body) => {
      posts++;
      trace.push("reply:POST");
      if (replyFailures-- > 0) throw new Error("temporary reply transport failure");
      const reply = comment(String(1000 + posts), body, bot);
      comments.push(reply);
      trace.push("reply:remote-confirmed");
      return reply;
    },
    addIssueCommentReaction: async (_ref, _id, content) => {
      if (content !== "eyes") requireDelivery();
      trace.push(`reaction:POST:${content}`);
      const id = `${bot}:${content}`;
      reactions.set(id, { id, content, user: { login: bot } });
      return missingId && content === "eyes" ? undefined : { id };
    },
    listIssueCommentReactions: async (_ref, _id, { content }) => {
      trace.push(`reaction:list:${content}`);
      return [...reactions.values()].filter((reaction) => reaction.content === content);
    },
    deleteIssueCommentReaction: async (_ref, _id, id) => {
      requireDelivery();
      if (reactions.has(id)) expect(reactions.get(id)?.user.login).toBe(bot);
      trace.push(`reaction:DELETE:${id}`);
      reactions.delete(id);
      return deletionMissing ? "missing" : "deleted";
    },
  };
  const vcs = new Proxy(methods, {
    get(target, property) {
      if (property in target) return Reflect.get(target, property);
      throw new Error(`Unexpected offline VCS access: ${String(property)}`);
    },
  }) as VcsProvider;
  const opts: CommandExecutorOptions = {
    post: true,
    ref,
    state: resource.state,
    vcs,
    expectedBotLogin: bot,
    now: () => clock,
    acquireReviewLease: () => true,
    review: async () => {
      trace.push("command:execute");
      executions++;
      return { runId: "acceptance-run", posted: false };
    },
  };
  resource.state.initializeCommandCutoff({
    repo: ref.repo,
    number: ref.number,
    since: "2000-01-01T00:00:00.000Z",
    since_id: "0",
    after_id: "0",
  });
  return {
    opts,
    source,
    trace,
    comments,
    reactions,
    get state() {
      return resource.state;
    },
    get executions() {
      return executions;
    },
    get posts() {
      return posts;
    },
    failReply() {
      replyFailures++;
    },
    omitEyesId() {
      missingId = true;
    },
    returnDeletion404() {
      deletionMissing = true;
    },
    setThreads(value: ReviewThread[]) {
      threads = value;
    },
    advanceTo(value: string) {
      clock = Date.parse(value);
      setSystemTime(clock);
    },
    expireClaim() {
      const db = new Database(path);
      try {
        db.query("UPDATE pr_commands SET claimed_at = ? WHERE repo = ? AND pr = ? AND comment_id = ?").run(
          "2000-01-01T00:00:00.000Z",
          key.repo,
          key.pr,
          key.comment_id,
        );
      } finally {
        db.close();
      }
    },
    reopenEyes() {
      const db = new Database(path);
      try {
        db.run(
          "UPDATE pr_command_reactions SET removed_at=NULL, deleted_reaction_id=NULL WHERE repo=? AND pr=? AND comment_id=? AND content='eyes'",
          [key.repo, key.pr, key.comment_id],
        );
        db.run(
          "DELETE FROM command_effects WHERE repo=? AND pr=? AND comment_id=? AND effect='eyes-delete'",
          [key.repo, key.pr, key.comment_id],
        );
      } finally {
        db.close();
      }
    },
    legacyAckDispatch() {
      // Seed actual on-disk pre-upgrade dispatch evidence, not mocked reads.
      const db = new Database(path);
      try {
        db.run(
          "INSERT INTO command_effects(repo,pr,comment_id,effect,started_at,attempted_at,attempts,next_at) VALUES (?,?,?,'ack-add',?,?,1,?)",
          [
            key.repo,
            key.pr,
            key.comment_id,
            new Date(clock).toISOString(),
            new Date(clock).toISOString(),
            new Date(clock + 60_000).toISOString(),
          ],
        );
      } finally {
        db.close();
      }
    },
    legacyAck(old = false) {
      const db = new Database(path);
      try {
        db.run(
          "UPDATE pr_commands SET acked_at = ?, next_delivery_at = NULL WHERE repo = ? AND pr = ? AND comment_id = ?",
          [new Date(clock).toISOString(), key.repo, key.pr, key.comment_id],
        );
        if (old)
          db.run(
            "UPDATE pr_commands SET delivery_started_at='2000-01-01T00:00:00.000Z', created_at='2000-01-01T00:00:00.000Z', updated_at='2000-01-01T00:00:00.000Z' WHERE repo=? AND pr=? AND comment_id=?",
            [key.repo, key.pr, key.comment_id],
          );
        db.run(
          "DELETE FROM command_effects WHERE repo = ? AND pr = ? AND comment_id = ? AND effect = 'review-success-delete'",
          [key.repo, key.pr, key.comment_id],
        );
        db.run(
          "UPDATE pr_command_reactions SET removed_at = NULL WHERE repo = ? AND pr = ? AND comment_id = ? AND content = '+1'",
          [key.repo, key.pr, key.comment_id],
        );
      } finally {
        db.close();
      }
    },
    async reopen() {
      resource.state.close();
      resource.state = await StateDb.open(path);
      opts.state = resource.state;
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Entry = "polling" | "single-comment";
function intake(f: Fixture, entry: Entry) {
  return entry === "polling" ? processPrCommands(f.opts) : processPrCommand(f.opts, f.source);
}
function expectClean(f: Fixture) {
  expect(f.state.getPrCommand(key)?.acked_at).toBeTruthy();
  expect(f.state.getPrCommandReaction(eyesKey)?.removed_at).toBeTruthy();
  expect(f.reactions.has(`${bot}:eyes`)).toBe(false);
}

for (const command of ["review", "ultrareview"]) {
  test(`${command} cleans only own legacy success reaction after reopen and retries DELETE without replay`, async () => {
    const f = await fixture();
    f.source.body = `@revu ${command}`;
    await intake(f, "single-comment");
    expect(f.trace).not.toContain("reaction:POST:+1");
    const success = { ...key, content: "+1" as const };
    f.legacyAck(true);
    f.state.recordPrCommandReactionAdded({ ...success, reaction_id: "legacy" });
    for (const [id, login] of [
      ["legacy", bot],
      ["human", "human"],
      ["other-bot", "other[bot]"],
    ] as const)
      f.reactions.set(id, { id, content: "+1", user: { login } });
    await f.reopen();
    const maintenance = () =>
      f.state.listCommandMaintenancePrs({
        at: new Date().toISOString(),
        staleBefore: "2000-01-01T00:00:00.000Z",
      });
    expect(maintenance()).toContainEqual({ repo: ref.repo, pr: ref.number });
    expect(f.state.listPendingPrCommands(ref.repo, ref.number)).toHaveLength(1);
    const remove = f.opts.vcs.deleteIssueCommentReaction;
    if (!remove) throw new Error("Missing deletion capability");
    let tries = 0;
    f.opts.vcs.deleteIssueCommentReaction = async (...args) => {
      if (++tries === 1) throw new Error("DELETE timeout");
      return remove(...args);
    };
    await intake(f, "polling");
    expect(f.state.getPrCommandReaction(success)?.removed_at).toBeNull();
    expect(maintenance()).toEqual([]);
    const due = f.state.getCommandEffect({ ...key, effect: "review-success-delete" })?.next_at;
    expect(due).toBeTruthy();
    f.advanceTo(due ?? "");
    await f.reopen();
    await intake(f, "polling");
    expect(tries).toBe(2);
    expect(f.reactions.has("legacy")).toBe(false);
    expect(f.reactions.has("human")).toBe(true);
    expect(f.reactions.has("other-bot")).toBe(true);
    expect(f.state.getPrCommandReaction(success)?.removed_at).toBeTruthy();
    expect(maintenance()).toEqual([]);
    expect(f.state.listPendingPrCommands(ref.repo, ref.number)).toEqual([]);
    expect(f.executions).toBe(1);
    expect(f.posts).toBe(1);
  });
}

for (const command of ["review", "ultrareview"]) {
  for (const recovery of ["poll", "webhook", "explicit-retry"] as const) {
    test(`${command} recovers cleaned acknowledgement after persistence crash via ${recovery}`, async () => {
      const clock = new VirtualWebhookClock();
      const f = await fixture();
      f.source.body = `@revu ${command}`;
      const crash = spyOn(f.state, "markPrCommandAcked").mockImplementation(() => {
        expect(f.state.getPrCommandReaction({ ...key, content: "+1" })?.removed_at).toBeTruthy();
        expect(f.state.getPrCommandReaction(eyesKey)?.removed_at).toBeTruthy();
        throw new Error("crash after durable cleanup before acknowledgement");
      });
      try {
        await expect(intake(f, "single-comment")).rejects.toThrow("crash after durable cleanup");
        expect(crash).toHaveBeenCalledTimes(1);
      } finally {
        crash.mockRestore();
      }
      const removed = f.state.listPrCommandReactions(key);
      expect(f.state.getPrCommand(key)?.acked_at).toBeNull();
      // Model an abandoned delivery/effect owner as well as a rejected completion write.
      const at = new Date().toISOString();
      expect(f.state.acquirePrCommandDelivery({ ...key, owner: "dead", staleBefore: at })).toBe(true);
      expect(f.state.acquireCommandEffects({ ...key, owner: "dead", at })).toBe(true);
      f.state.releasePrCommandDelivery({ ...key, owner: "dead" });
      const beforeContender = [...f.trace];
      await deliverCommand(f.opts, key.comment_id);
      expect(f.state.getPrCommand(key)?.acked_at).toBeNull();
      expect(f.trace).toEqual(beforeContender);
      expect(f.state.acquirePrCommandDelivery({ ...key, owner: "dead", staleBefore: at })).toBe(true);
      await clock.advance(11 * 60_000);
      f.advanceTo(new Date(clock.now()).toISOString());
      await f.reopen();
      if (recovery === "explicit-retry") expect(f.state.retryPrCommandDelivery(key)).toBe(true);
      expect(f.state.listPrCommandReactions(key)).toEqual(removed);
      const discover = () => ({
        receipts: f.state.listPendingPrCommands(ref.repo, ref.number, new Date().toISOString()),
        prs: f.state.listCommandMaintenancePrs({
          at: new Date().toISOString(),
          staleBefore: new Date(Date.now() - 600_000).toISOString(),
        }),
      });
      const found = discover();
      // Assert both discovery paths together so the parent failure records both omissions.
      expect({ receipts: found.receipts.length, prs: found.prs }).toEqual({
        receipts: 1,
        prs: [{ repo: ref.repo, pr: ref.number }],
      });
      const before = [...f.trace];
      if (recovery === "webhook") {
        f.state.acquireServiceLease({
          name: "webhook-worker",
          owner: "worker",
          now: new Date().toISOString(),
        });
        const worker = startWebhookService({
          state: f.state,
          config: ConfigSchema.parse({ repos: [{ path: ".", post: true }] }),
          repositories: [{ repo: ref.repo, installationId: 1, expectedBotLogin: bot }],
          provider: f.opts.vcs,
          owner: "worker",
          mode: "execute",
          clock,
          now: clock.now,
        });
        try {
          await clock.advance(60_000);
        } finally {
          await worker.stop();
        }
      } else {
        await processPrCommands(f.opts);
      }
      expectClean(f);
      expect(f.state.listPrCommandReactions(key)).toEqual(removed);
      // Poll intake may list source comments; completion itself performs no network work.
      expect(f.trace.slice(before.length)).toEqual(recovery === "webhook" ? [] : ["comments:list"]);
      expect(f.executions).toBe(1);
      expect(f.posts).toBe(1);
      expect(discover()).toEqual({ receipts: [], prs: [] });
    });
  }
}

test("old acknowledged review keeps eyes cleanup discoverable after success cleanup finishes", async () => {
  const f = await fixture();
  await intake(f, "single-comment");
  f.legacyAck(true);
  f.state.recordPrCommandReactionAdded({ ...key, content: "+1", reaction_id: "legacy" });
  f.reactions.set("legacy", { id: "legacy", content: "+1", user: { login: bot } });
  // Historical unfinished eyes cleanup, independent of the old acknowledgement.
  f.state.recordPrCommandReactionIntent({ ...eyesKey });
  // Recreate the pre-upgrade unresolved cleanup row, not a new eyes POST.
  f.reopenEyes();
  f.reactions.set(`${bot}:eyes`, { id: `${bot}:eyes`, content: "eyes", user: { login: bot } });
  const remove = f.opts.vcs.deleteIssueCommentReaction;
  if (!remove) throw new Error("Missing deletion fixture");
  let failed = false;
  f.opts.vcs.deleteIssueCommentReaction = async (...args) => {
    if (args[2] === `${bot}:eyes` && !failed) {
      failed = true;
      throw new Error("eyes DELETE unavailable");
    }
    return remove(...args);
  };
  await intake(f, "polling");
  expect(f.state.getPrCommandReaction({ ...key, content: "+1" })?.removed_at).toBeTruthy();
  expect(f.state.getPrCommandReaction(eyesKey)?.removed_at).toBeNull();
  expect(f.state.getPrCommand(key)?.stuck_at).toBeNull();
  f.advanceTo(f.state.getCommandEffect({ ...key, effect: "eyes-delete" })?.next_at ?? "");
  await f.reopen();
  expect(
    f.state.listCommandMaintenancePrs({
      at: new Date().toISOString(),
      staleBefore: "2000-01-01T00:00:00.000Z",
    }),
  ).toContainEqual({ repo: key.repo, pr: key.pr });
  await intake(f, "polling");
  expectClean(f);
  expect(f.state.getPrCommand(key)?.next_delivery_at).toBeNull();
  expect(f.posts).toBe(1);
  expect(f.executions).toBe(1);
});

test("legacy cleanup retry resets its own fixed window without reply or execution replay", async () => {
  const f = await fixture();
  await intake(f, "single-comment");
  f.legacyAck(true);
  f.state.recordPrCommandReactionAdded({ ...key, content: "+1", reaction_id: "legacy" });
  f.reactions.set("legacy", { id: "legacy", content: "+1", user: { login: bot } });
  const remove = f.opts.vcs.deleteIssueCommentReaction;
  if (!remove) throw new Error("Missing deletion fixture");
  f.opts.vcs.deleteIssueCommentReaction = async () => {
    throw new Error("DELETE unavailable");
  };
  await intake(f, "polling");
  const started = f.state.getCommandEffect({ ...key, effect: "review-success-delete" })?.started_at ?? "";
  f.advanceTo(new Date(Date.parse(started) + 24 * 3_600_000).toISOString());
  await f.reopen();
  await intake(f, "polling");
  expect(f.state.getPrCommand(key)?.stuck_at).toBeTruthy();
  expect(f.state.getCommandEffect({ ...key, effect: "review-success-delete" })?.started_at).toBe(started);
  expect(f.state.retryPrCommandDelivery(key)).toBe(true);
  expect(f.state.getCommandEffect({ ...key, effect: "review-success-delete" })).toMatchObject({
    attempts: 0,
    next_at: null,
    stuck_at: null,
  });
  f.opts.vcs.deleteIssueCommentReaction = remove;
  await intake(f, "polling");
  expectClean(f);
  expect(f.state.getPrCommand(key)?.stuck_at).toBeNull();
  expect(f.posts).toBe(1);
  expect(f.executions).toBe(1);
  expect(f.trace).not.toContain("reaction:POST:+1");
});

test("successful review DELETE missing is idempotent and never resurrects ack", async () => {
  const f = await fixture();
  await intake(f, "single-comment");
  f.legacyAck();
  f.state.recordPrCommandReactionAdded({ ...key, content: "+1", reaction_id: "already-gone" });
  f.returnDeletion404();
  await f.reopen();
  await intake(f, "polling");
  expect(f.state.getPrCommandReaction({ ...key, content: "+1" })?.removed_at).toBeTruthy();
  const trace = [...f.trace];
  await f.reopen();
  await intake(f, "polling");
  expect(f.trace.filter((entry) => entry.startsWith("reaction:"))).toEqual(
    trace.filter((entry) => entry.startsWith("reaction:")),
  );
  expect(f.trace).not.toContain("reaction:POST:+1");
  expect(f.posts).toBe(1);
  expect(f.executions).toBe(1);
});

test("success DELETE loses ownership immediately before transport dispatch", async () => {
  const f = await fixture();
  await intake(f, "single-comment");
  f.legacyAck();
  f.state.recordPrCommandReactionAdded({ ...key, content: "+1", reaction_id: "legacy" });
  f.reactions.set("legacy", { id: "legacy", content: "+1", user: { login: bot } });
  let owned = true;
  f.opts.ownsCommand = () => owned;
  let writes = 0;
  f.opts.vcs.deleteIssueCommentReaction = async (_ref, _comment, _id, options) => {
    owned = false; // asynchronous auth has completed; transport fence is next.
    options?.beforeWrite?.();
    writes++;
    return "deleted";
  };
  await intake(f, "polling");
  expect(writes).toBe(0);
  expect(f.reactions.has("legacy")).toBe(true);
  expect(f.state.getPrCommandReaction({ ...key, content: "+1" })?.removed_at).toBeNull();
  expect(f.executions).toBe(1);
});

for (const discovery of ["cap", "timeout"] as const) {
  test(`legacy success ${discovery} preserves pending despite stored-id DELETE`, async () => {
    const f = await fixture();
    await intake(f, "single-comment");
    f.legacyAck();
    const success = { ...key, content: "+1" as const };
    f.state.recordPrCommandReactionAdded({ ...success, reaction_id: "legacy" });
    f.reactions.set("legacy", { id: "legacy", content: "+1", user: { login: bot } });
    f.opts.vcs.listIssueCommentReactions = async () => {
      if (discovery === "timeout") throw new Error("listing timeout");
      return Array.from({ length: 100 }, (_, i) => ({
        id: String(i),
        content: "+1",
        user: { login: "human" },
      }));
    };
    await deliverCommand(f.opts, key.comment_id);
    expect(f.reactions.has("legacy")).toBe(false);
    expect(f.state.getPrCommandReaction(success)).toMatchObject({
      removed_at: null,
      deleted_reaction_id: "legacy",
    });
    expect(f.state.getCommandEffect({ ...key, effect: "review-success-delete" })?.next_at).toBeTruthy();
    expect(f.executions).toBe(1);
    expect(f.posts).toBe(1);
  });
}

test("ambiguous old success POST cannot be declared absent by an empty list or retry", async () => {
  const f = await fixture();
  f.failReply();
  await intake(f, "single-comment");
  f.advanceTo(f.state.getPrCommand(key)?.next_delivery_at ?? "");
  f.state.markPrCommandReplyPosted({ ...key, reply_comment_id: "confirmed" });
  f.state.recordPrCommandReactionIntent({ ...key, content: "+1" });
  f.legacyAckDispatch();
  await f.reopen();
  await deliverCommand(f.opts, key.comment_id);
  expect(f.state.getPrCommandReaction({ ...key, content: "+1" })?.removed_at).toBeNull();
  expect(f.state.getPrCommand(key)?.acked_at).toBeNull();
  expect(f.state.getCommandEffect({ ...key, effect: "review-success-delete" })?.next_at).toBeTruthy();
  expect(f.state.retryPrCommandDelivery(key)).toBe(true);
  await intake(f, "polling");
  expect(f.state.getPrCommandReaction({ ...key, content: "+1" })?.removed_at).toBeNull();
  // A late real owned reaction is valid reconciliation evidence, unlike an
  // empty list, retry reset or DELETE/missing result.
  f.reactions.set("late-ack", { id: "late-ack", content: "+1", user: { login: bot } });
  f.advanceTo(f.state.getCommandEffect({ ...key, effect: "review-success-delete" })?.next_at ?? "");
  await intake(f, "polling");
  expect(f.state.getPrCommandReaction({ ...key, content: "+1" })?.added_at).toBeTruthy();
  expect(f.state.getPrCommandReaction({ ...key, content: "+1" })?.removed_at).toBeNull();
  f.advanceTo(f.state.getCommandEffect({ ...key, effect: "review-success-delete" })?.next_at ?? "");
  await f.reopen();
  await intake(f, "polling");
  expectClean(f);
  expect(f.state.getPrCommandReaction({ ...key, content: "+1" })?.removed_at).toBeTruthy();
  expect(f.trace).not.toContain("reaction:POST:+1");
  expect(f.executions).toBe(1);
  expect(f.posts).toBe(1);
});

for (const state of ["claimed", "unconfirmed", "owner-lost"] as const) {
  test(`success cleanup is fenced when ${state}`, async () => {
    const f = await fixture();
    f.failReply();
    await intake(f, "single-comment");
    f.advanceTo(f.state.getPrCommand(key)?.next_delivery_at ?? "");
    if (state !== "unconfirmed") f.state.markPrCommandReplyPosted({ ...key, reply_comment_id: "confirmed" });
    if (state === "claimed")
      spyOn(f.state, "getPrCommand").mockImplementation(
        () =>
          ({
            status: "claimed",
            claim_token: "replacement",
            reply_posted_at: new Date().toISOString(),
          }) as ReturnType<StateDb["getPrCommand"]>,
      );
    const before = [...f.trace];
    await completeCommandReactions(f.opts, key.comment_id, () => state !== "owner-lost");
    expect(f.trace).toEqual(before);
    expect(f.reactions.has(`${bot}:eyes`)).toBe(true);
  });
}

test("gh polling cleans up its stored eyes id without App identity", async () => {
  const f = await fixture();
  const { expectedBotLogin: _app, ...gh } = f.opts;
  await processPrCommands({ ...gh, replyAuthorLogin: bot });
  expectClean(f);
  expect(f.trace).toContain(`reaction:DELETE:${bot}:eyes`);
});

for (const { storedId, actor, cleaned } of [
  { storedId: true, actor: false, cleaned: true },
  { storedId: true, actor: true, cleaned: true },
  { storedId: false, actor: true, cleaned: true },
  { storedId: false, actor: false, cleaned: false },
]) {
  test(`gh cleanup authority: stored=${storedId} actor=${actor}`, async () => {
    const f = await fixture();
    f.failReply();
    if (!storedId) f.omitEyesId();
    await intake(f, "polling");
    const pending = f.state.getPrCommand(key);
    expect(pending?.next_delivery_at).toBeTruthy();
    f.advanceTo(pending?.next_delivery_at ?? "");
    f.state.markPrCommandReplyPosted({ ...key, reply_comment_id: "1002" });
    f.state.recordPrCommandReactionIntent({ ...key, content: "+1" });
    f.state.recordPrCommandReactionAdded({ ...key, content: "+1", reaction_id: "ack" });
    f.reactions.set("ack", { id: "ack", content: "+1", user: { login: bot } });
    const { expectedBotLogin: _app, ...gh } = f.opts;
    const opts = { ...gh, ...(actor ? { replyAuthorLogin: bot } : {}) };
    // Other people's eyes are never cleanup authority.
    f.reactions.set("human-eyes", { id: "human-eyes", content: "eyes", user: { login: "human" } });
    await completeCommandReactions(opts, key.comment_id, () => true);
    expect(!!f.state.getPrCommandReaction(eyesKey)?.removed_at).toBe(cleaned);
    expect(!!f.state.getPrCommand(key)?.acked_at).toBe(cleaned);
    expect(f.trace.includes(`reaction:DELETE:${bot}:eyes`)).toBe(cleaned);
    expect(f.reactions.has("human-eyes")).toBe(true);
    if (!cleaned) {
      const effect = f.state.getCommandEffect({ ...key, effect: "eyes-delete" });
      expect(effect?.next_at).toBeTruthy();
      expect(effect?.error).toContain("identity");
      f.advanceTo(new Date(Date.parse(effect?.started_at ?? "") + 24 * 60 * 60_000).toISOString());
      await completeCommandReactions(opts, key.comment_id, () => true);
      expect(f.state.getPrCommand(key)?.stuck_at).toBeTruthy();
      expect(f.state.getPrCommand(key)?.acked_at).toBeNull();
      expect(f.reactions.has(`${bot}:eyes`)).toBe(true);
    }
  });
}

for (const entry of ["polling", "single-comment"] as const) {
  test(`lifecycle ${entry}: confirmed delivery precedes ack and cleanup; receipt deduplicates`, async () => {
    const f = await fixture();
    expect(await intake(f, entry)).toMatchObject({ status: "completed", reviewRan: true });
    expect(f.trace).toEqual([
      ...(entry === "polling" ? ["comments:list"] : []),
      "reaction:list:eyes",
      "reaction:POST:eyes",
      "command:execute",
      "reply:POST",
      "reply:remote-confirmed",
      "reaction:list:+1",
      "reaction:list:eyes",
      "delivery-confirmed",
      `reaction:DELETE:${bot}:eyes`,
    ]);
    expect(f.state.getPrCommand(key)).toMatchObject({
      status: "completed",
      reply_kind: "text",
      reply_comment_id: "1001",
      run_id: "acceptance-run",
      delivery_attempts: 1,
    });
    expect(f.comments.find((reply) => reply.id === "1001")?.body).toBe(
      markedCommandReply("Review completed without posting a review.", key.comment_id),
    );
    expectClean(f);
    await f.reopen();
    await intake(f, entry);
    await deliverCommand(f.opts, key.comment_id);
    expect(f.executions).toBe(1);
    expect(f.posts).toBe(1);
    expect(f.trace.filter((call) => call === "reaction:POST:+1")).toHaveLength(0);
  });

  test(`lifecycle ${entry}: reply failure preserves eyes; scheduled delivery retries without execution`, async () => {
    const f = await fixture();
    f.failReply();
    await intake(f, entry);
    const pending = f.state.getPrCommand(key);
    expect(pending?.reply_posted_at).toBeNull();
    expect(pending?.acked_at).toBeNull();
    expect(pending?.next_delivery_at).toBeTruthy();
    expect(f.state.getPrCommandReaction(eyesKey)?.removed_at).toBeNull();
    expect(f.reactions.has(`${bot}:eyes`)).toBe(true);
    expect(f.trace.some((call) => call.includes("DELETE") || call === "reaction:POST:+1")).toBe(false);
    await f.reopen();
    f.advanceTo(new Date(Date.parse(pending?.next_delivery_at ?? "") - 1).toISOString());
    await processPrCommands(f.opts);
    expect(f.posts).toBe(1);
    f.advanceTo(pending?.next_delivery_at ?? "");
    await processPrCommands(f.opts);
    expect(f.executions).toBe(1);
    expect(f.posts).toBe(2);
    expect(f.state.getPrCommand(key)?.delivery_attempts).toBe(2);
    expectClean(f);
  });

  test(`lifecycle ${entry}: crash after reply POST adopts remote marker without duplicate POST`, async () => {
    const f = await fixture();
    const crash = spyOn(f.state, "markPrCommandReplyPosted").mockImplementation(() => {
      throw new Error("injected crash after reply POST");
    });
    try {
      await intake(f, entry);
    } catch (error) {
      expect(String(error)).toContain("injected crash");
    } finally {
      crash.mockRestore();
    }
    expect(f.posts).toBe(1);
    expect(f.comments.filter((reply) => reply.author.login === bot)).toHaveLength(1);
    expect(f.state.getPrCommand(key)?.reply_attempted_at).toBeTruthy();
    expect(f.state.getPrCommand(key)?.reply_posted_at).toBeNull();
    expect(f.reactions.has(`${bot}:eyes`)).toBe(true);
    await f.reopen();
    f.advanceTo(f.state.getPrCommand(key)?.next_delivery_at ?? "");
    await processPrCommands(f.opts);
    expect(f.executions).toBe(1);
    expect(f.posts).toBe(1);
    expect(f.state.getPrCommand(key)?.reply_comment_id).toBe("1001");
    expectClean(f);
  });

  test(`lifecycle ${entry}: crash after eyes POST preserves intent and cleans only bot-owned eyes`, async () => {
    const f = await fixture();
    f.omitEyesId();
    const crash = spyOn(f.state, "recordPrCommandReactionAdded").mockImplementation(() => {
      throw new Error("injected crash after eyes POST");
    });
    await expect(intake(f, entry)).rejects.toThrow("injected crash after eyes POST");
    crash.mockRestore();
    const intent = f.state.getPrCommandReaction(eyesKey);
    expect(intent?.intent_at).toBeTruthy();
    expect(intent?.reaction_id).toBeNull();
    expect(intent?.added_at).toBeNull();
    expect(f.executions).toBe(0);
    f.reactions.set("human-eyes", { id: "human-eyes", content: "eyes", user: { login: "member" } });
    f.reactions.set("other-bot-eyes", {
      id: "other-bot-eyes",
      content: "eyes",
      user: { login: "other[bot]" },
    });
    const remoteEyes = f.reactions.get(`${bot}:eyes`);
    expect(remoteEyes).toBeDefined();
    f.reactions.delete(`${bot}:eyes`);
    if (remoteEyes) f.reactions.set(remoteEyes.id, remoteEyes);
    await f.reopen();
    // Expire only the sandbox lease; polling must perform interruption recovery.
    expect(f.state.getPrCommand(key)?.claim_token).toBeTruthy();
    f.expireClaim();
    f.returnDeletion404();
    await processPrCommands(f.opts);
    expect(f.executions).toBe(0);
    expect(f.state.getPrCommandReaction(eyesKey)?.intent_at).toBe(intent?.intent_at);
    expect(f.state.getPrCommandReaction(eyesKey)?.reaction_id).toBe(`${bot}:eyes`);
    expect(f.trace).toContain("reaction:list:eyes");
    expect(f.trace.filter((call) => call.startsWith("reaction:DELETE:"))).toEqual([
      `reaction:DELETE:${bot}:eyes`,
    ]);
    expect([...f.reactions.keys()]).toContain("human-eyes");
    expect([...f.reactions.keys()]).toContain("other-bot-eyes");
    expect(f.trace).toContain("reaction:POST:confused");
    expectClean(f);
  });

  test(`lifecycle ${entry}: explicit posted review is delivery evidence without text POST`, async () => {
    const f = await fixture();
    let reviews = 0;
    f.opts.review = async () => {
      reviews++;
      f.trace.push("review:remote-confirmed");
      return { runId: "posted-review-run", posted: true };
    };
    await intake(f, entry);
    expect(f.state.getPrCommand(key)).toMatchObject({
      reply_kind: "review",
      reply: null,
      reply_comment_id: null,
      run_id: "posted-review-run",
    });
    expect(f.state.getPrCommand(key)?.reply_posted_at).toBeTruthy();
    expect(f.trace).not.toContain("reaction:POST:+1");
    expect(f.trace.indexOf("review:remote-confirmed")).toBeLessThan(
      f.trace.indexOf(`reaction:DELETE:${bot}:eyes`),
    );
    expect(f.posts).toBe(0);
    expectClean(f);
    await f.reopen();
    await intake(f, entry);
    expect(reviews).toBe(1);
  });

  test(`lifecycle ${entry}: stale execution owner cannot finish or clean successor claim`, async () => {
    const f = await fixture();
    f.opts.review = async () => {
      const old = f.state.getPrCommand(key);
      const oldKey = { ...key, claim_token: old?.claim_token ?? "" };
      expect(f.state.deferPrCommand(oldKey)).toBe(true);
      expect(
        f.state.claimPrCommand({
          ...key,
          claim_token: "successor-owner",
          command: "review",
          actor: "member",
          target_head: ref.head_sha,
          body_digest: "c".repeat(64),
          created_at: f.source.created_at,
        }),
      ).toBe(true);
      expect(f.state.renewPrCommand(oldKey)).toBe(false);
      return { runId: "stale-run", posted: false };
    };
    await intake(f, entry);
    await deliverCommand(f.opts, key.comment_id);
    expect(f.state.getPrCommand(key)).toMatchObject({ status: "claimed", claim_token: "successor-owner" });
    expect(f.posts).toBe(0);
    expect(f.reactions.has(`${bot}:eyes`)).toBe(true);
    expect(f.trace.some((call) => call.includes("DELETE") || call === "reaction:POST:+1")).toBe(false);
  });
}

test("lifecycle bot-authored marked replies reach neither command execution nor feedback classification", async () => {
  const f = await fixture();
  const reply = comment("43", markedCommandReply("@revu review\nAlways require this check", "42"), bot);
  f.comments.splice(0, f.comments.length, reply);
  await processPrCommands(f.opts);
  await processPrCommand(f.opts, reply);
  expect(f.executions).toBe(0);
  expect(f.posts).toBe(0);
  expect(f.state.getPrCommand({ ...key, comment_id: reply.id })).toBeNull();

  const fingerprint = "d".repeat(40);
  f.state.startRun({ id: "feedback-seed", repo: ref.repo, pr: ref.number, mode: "pr" });
  f.state.recordSuccessfulPost({
    repo: ref.repo,
    pr: ref.number,
    head_sha: ref.head_sha,
    run_id: "feedback-seed",
    summary_comment_id: "900",
    findings: [
      {
        comment_id: "901",
        thread_id: "thread-1",
        finding: {
          id: fingerprint,
          fingerprint,
          source: "correctness",
          kind: "bug",
          severity: "high",
          file: "src/example.ts",
          line: 1,
          title: "Seed finding",
          body: "Seed body",
          confidence: 1,
          verdict: "real",
        },
      },
    ],
  });
  f.setThreads([
    {
      id: "thread-1",
      fingerprint,
      file: "src/example.ts",
      line: 1,
      resolved: false,
      comments: [
        {
          id: reply.id,
          author: bot,
          author_is_bot: true,
          path: "src/example.ts",
          original_line: 1,
          original_commit_id: ref.head_sha,
          body: reply.body,
          created_at: reply.created_at,
        },
      ],
    },
  ]);
  let classifications = 0;
  const result = await runFeedback({
    repoPath: resources[0]?.dir ?? "",
    repoKey: ref.repo,
    pr: ref.number,
    config: ConfigSchema.parse({ review: { profile: "standard" }, decisions: { backend: "off" } }),
    provider: f.opts.vcs,
    db: f.state,
    expectedBotLogin: bot,
    runner: {
      name: "offline-classifier-guard",
      check: async () => ({ ok: true, detail: "offline" }),
      run: async () => {
        classifications++;
        throw new Error("Bot reply must never reach classifier");
      },
    },
  });
  expect(result.status).toBe("ok");
  expect(result.actionable).toBe(0);
  expect(classifications).toBe(0);
});
