import { expect, spyOn, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_MARKER } from "../src/output/summary.ts";
import { StateDb } from "../src/state/db.ts";
import { GhVcsProvider } from "../src/vcs/gh.ts";
import { VcsWriteNotDispatched, type VcsWriteOptions } from "../src/vcs/provider.ts";
import { commandWriteFence, leaseOwnership } from "../src/webhook/lifecycle.ts";
import { checkedGhResponses } from "./helpers/webhook-worker/gh-responses.ts";

const ref = { repo: "o/r", number: 7 };
const sha = "a".repeat(40);
const summary = `${SUMMARY_MARKER}\nsummary`;
const comments = [{ fingerprint: "fp", path: "a.ts", line: 1, side: "RIGHT" as const, body: "finding" }];
const issueComment = {
  id: 42,
  body: "reply",
  user: { login: "revu[bot]", type: "Bot" },
  author_association: "NONE",
  created_at: "2026-10-28T00:00:00Z",
  updated_at: "2026-10-28T00:00:00Z",
};
const cases: {
  name: string;
  responses: unknown[];
  reads: number;
  writes: number;
  run: (gh: GhVcsProvider, options: VcsWriteOptions) => Promise<unknown>;
}[] = [
  {
    name: "review POST",
    responses: [[], { id: 9 }, [{ id: 10, body: "finding\n<!-- revu:fp -->" }], { id: 42 }],
    reads: 1,
    writes: 2,
    run: (gh, options) =>
      gh.postReview(ref, { commitId: sha, event: "COMMENT", comments, summaryMarkdown: summary, ...options }),
  },
  ...[false, true].map((existing) => ({
    name: `summary ${existing ? "update" : "create"}`,
    responses: [existing ? [{ id: 42, body: summary }] : [], { id: 42 }],
    reads: 1,
    writes: 1,
    run: (gh: GhVcsProvider, options: VcsWriteOptions) =>
      gh.postReview(ref, {
        commitId: sha,
        event: "COMMENT",
        comments: [],
        summaryMarkdown: summary,
        ...options,
      }),
  })),
  {
    name: "reaction add",
    responses: [{ id: 123 }],
    reads: 0,
    writes: 1,
    run: (gh, options) => gh.addIssueCommentReaction(ref, "42", "eyes", options),
  },
  {
    name: "reaction delete",
    responses: [{}],
    reads: 0,
    writes: 1,
    run: (gh, options) => gh.deleteIssueCommentReaction(ref, "42", "123", options),
  },
  {
    name: "terminal reply",
    responses: [issueComment],
    reads: 0,
    writes: 1,
    run: (gh, options) => gh.postIssueComment(ref, "reply", options),
  },
  {
    name: "thread reply",
    responses: [{ data: {} }],
    reads: 0,
    writes: 1,
    run: (gh, options) => gh.reply(ref, "thread", "reply", options),
  },
  {
    name: "thread resolve",
    responses: [{ data: { resolveReviewThread: { thread: { isResolved: true } } } }],
    reads: 0,
    writes: 1,
    run: (gh, options) => gh.resolveThread(ref, "thread", options),
  },
  {
    name: "ref create",
    responses: [{ ref: "refs/heads/fix", object: { sha } }],
    reads: 0,
    writes: 1,
    run: (gh, options) => gh.createRef(ref.repo, "fix", sha, options),
  },
];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fakeGh(responses: unknown[]) {
  const dir = await mkdtemp(join(tmpdir(), "revu-dispatch-"));
  const bin = join(dir, "gh.ts");
  const log = join(dir, "calls.json");
  await Bun.write(
    bin,
    [
      "#!/usr/bin/env bun",
      "await Bun.stdin.text();",
      `const log = ${JSON.stringify(log)};`,
      "const calls = await Bun.file(log).exists() ? await Bun.file(log).json() : [];",
      "const index = calls.length;",
      "calls.push(Bun.argv.slice(2));",
      "await Bun.write(log, JSON.stringify(calls));",
      `process.stdout.write(JSON.stringify(${JSON.stringify(responses)}[index]));`,
    ].join("\n"),
  );
  await chmod(bin, 0o755);
  return {
    dir,
    bin,
    calls: async (): Promise<string[][]> => ((await Bun.file(log).exists()) ? Bun.file(log).json() : []),
  };
}

for (const entry of cases) {
  for (const outcome of ["ownership lost", "shutdown", "passing"] as const) {
    test(`${entry.name}: transport dispatch fence after token refresh (${outcome})`, async () => {
      const responses = await checkedGhResponses(entry.responses, (gh) => entry.run(gh, {}));
      const fixture = await fakeGh(responses);
      const refreshing = deferred();
      const refreshed = deferred();
      const controller = new AbortController();
      const state = await StateDb.open(":memory:");
      const lease = { repo: ref.repo, pr: ref.number, owner: "A" };
      expect(state.acquirePrReviewLease({ ...lease, staleBefore: "2000-01-01T00:00:00Z" })).toBe(true);
      let tokens = 0;
      let checks = 0;
      const fence = commandWriteFence(leaseOwnership(() => state.renewPrReviewLease(lease)));
      const failure = new Error(outcome);
      const gh = new GhVcsProvider(fixture.bin, {
        tokenForRepo: async () => {
          if (++tokens === entry.reads + 1) {
            refreshing.resolve();
            await refreshed.promise;
          }
          return "fake-token";
        },
      });
      const spawn = spyOn(Bun, "spawn");
      const pending = entry.run(gh, {
        signal: controller.signal,
        beforeWrite: () => {
          checks++;
          fence();
        },
      });
      // Attach rejection handling before releasing the controllable refresh.
      const result = pending.then(
        () => undefined,
        (error: unknown) => error,
      );
      try {
        await refreshing.promise;
        expect(await fixture.calls()).toHaveLength(entry.reads);
        const checksBeforeRefresh = checks;
        if (outcome === "ownership lost") {
          expect(state.releasePrReviewLease(lease)).toBe(true);
          expect(
            state.acquirePrReviewLease({ ...lease, owner: "B", staleBefore: "2000-01-01T00:00:00Z" }),
          ).toBe(true);
        }
        if (outcome === "shutdown") controller.abort(failure);
        refreshed.resolve();
        const error = await result;
        const calls = await fixture.calls();
        const writes = calls.filter(
          (args) =>
            args.includes("POST") ||
            args.includes("PATCH") ||
            args.includes("DELETE") ||
            args.includes("graphql"),
        );
        if (outcome === "passing") {
          expect(error).toBeUndefined();
          expect(writes).toHaveLength(entry.writes);
          expect(checks).toBe(entry.writes);
          if (entry.name === "review POST")
            expect(writes.filter((args) => args.includes("repos/o/r/pulls/7/reviews"))).toHaveLength(1);
        } else {
          expect(error).toBeInstanceOf(VcsWriteNotDispatched);
          if (outcome === "shutdown") expect((error as VcsWriteNotDispatched).cause).toBe(failure);
          else expect(String(error)).toContain("Command write ownership lost before transport dispatch");
          expect(writes).toHaveLength(0);
          expect(calls).toHaveLength(entry.reads);
          expect(spawn).toHaveBeenCalledTimes(entry.reads);
        }
        expect(checksBeforeRefresh).toBe(0);
      } finally {
        refreshed.resolve();
        await result;
        spawn.mockRestore();
        state.close();
        await rm(fixture.dir, { recursive: true, force: true });
      }
    });
  }
}
