import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseEvent, effectiveMaxComments, requestChangesWorkflow } from "../src/cli/pr.ts";
import { buildGithubReviewPlan } from "../src/output/github.ts";
import { renderReviewBody } from "../src/output/review-body.ts";
import { SUMMARY_MARKER, renderPrSummary } from "../src/output/summary.ts";
import { canonicalRepoPaths, parseGithubOrigin } from "../src/path.ts";
import { filterFindings } from "../src/stages/filter.ts";
import { StateDb } from "../src/state/db.ts";
import type { Finding } from "../src/types.ts";
import { GhVcsProvider } from "../src/vcs/gh.ts";
import {
  type VcsProvider,
  inlineBody,
  normalizeInlineCommentBody,
  stripAgentPrompt,
} from "../src/vcs/provider.ts";

type GhCall = { args: string[]; input: string };

const shaA = "a".repeat(40);
const shaB = "b".repeat(40);
function finding(line = 2, severity: Finding["severity"] = "high"): Finding {
  return {
    id: crypto.randomUUID(),
    source: "correctness",
    kind: "bug",
    severity,
    file: "src/a.ts",
    line,
    title: "Bug",
    body: "body",
    confidence: 1,
    verdict: "real",
  };
}

test("effectiveMaxComments scales changed files within the hard ceiling", () => {
  expect(effectiveMaxComments(10, 40)).toBe(40);
  expect(effectiveMaxComments(10, 3)).toBe(10);
  expect(effectiveMaxComments(10, 400)).toBe(100);
  expect(effectiveMaxComments(25, 3)).toBe(25);
  expect(effectiveMaxComments(25, 40)).toBe(40);
});

test("canonical repo paths ignore hostile repository selection", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-path-"));
  const canonical = await realpath(repo);
  const originalGitDir = Bun.env.GIT_DIR;
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo });
    expect(result.exitCode).toBe(0);
  };
  try {
    git("init");
    git("remote", "add", "origin", "https://github.com/Owner/Repo.git");
    Bun.env.GIT_DIR = join(repo, "hostile-git-dir");
    expect(await canonicalRepoPaths([repo])).toEqual({ "owner/repo": canonical, [repo]: canonical });
  } finally {
    if (originalGitDir === undefined) Bun.env.GIT_DIR = undefined;
    else Bun.env.GIT_DIR = originalGitDir;
    await rm(repo, { recursive: true, force: true });
  }
});

describe("Phase 2C GitHub output", () => {
  test("parses dotted GitHub origins and rejects lookalikes", () => {
    expect(parseGithubOrigin("git@github.com:Owner/re.po.git")).toBe("owner/re.po");
    expect(parseGithubOrigin("https://github.com/Owner-name/re_po.name.git/")).toBe("owner-name/re_po.name");
    expect(parseGithubOrigin("ssh://git@github.com/o/r")).toBe("o/r");
    for (const origin of [
      "https://github.com.evil/o/r.git",
      "https://github.com/../repo",
      "https://github.com/owner/..",
      "https://github.com/owner/repo.git?x=1",
      "https://github.com/owner/repo.git#readme",
      "https://user@github.com/owner/repo",
      "ssh://git@github.com:22/owner/repo",
      "https://github.com/owner/.git",
      "ssh://git@github.com/owner/.git",
      "git@github.com:owner/.git",
    ])
      expect(() => parseGithubOrigin(origin)).toThrow(/unsupported GitHub origin/);
  });

  test("parses GitHub origins with optional git and trailing slash only", () => {
    expect(parseGithubOrigin("https://github.com/Owner/Repo")).toBe("owner/repo");
    expect(parseGithubOrigin("https://github.com/Owner/Repo/")).toBe("owner/repo");
    expect(parseGithubOrigin("https://github.com/Owner/Repo.git/")).toBe("owner/repo");
    expect(parseGithubOrigin("ssh://git@github.com/Owner/Repo.git/")).toBe("owner/repo");
    expect(parseGithubOrigin("git@github.com:Owner/Repo.git/")).toBe("owner/repo");
    for (const origin of [
      "https://github.com/owner/repo/extra",
      "https://github.com//repo",
      "https://github.com/owner/",
      "https://github.com.evil/owner/repo.git",
    ])
      expect(() => parseGithubOrigin(origin)).toThrow(/unsupported GitHub origin/);
  });

  test("normalizes inline comment bodies for GitHub", () => {
    const fp = "1".repeat(40);
    const marker = `<!-- revu:${fp} -->`;
    expect(normalizeInlineCommentBody(`ok\u0000\u0001\u007f\n\t${marker}`)).toBe(`ok\n\t${marker}`);
    expect(normalizeInlineCommentBody(`snowman ☃\n\n${marker}`)).toBe(`snowman ☃\n\n${marker}`);
    const exact = `${"a".repeat(60_000 - marker.length - 2)}\n\n${marker}`;
    expect(new TextEncoder().encode(normalizeInlineCommentBody(exact)).length).toBe(60_000);
    const over = normalizeInlineCommentBody(`${"😀".repeat(20_000)}\n\n${marker}`);
    expect(new TextEncoder().encode(over).length).toBeLessThanOrEqual(60_000);
    expect(over).toContain("[revu: comment truncated]");
    expect(over.endsWith(marker)).toBe(true);
  });

  test("adds a safe collapsed agent prompt and drops it before truncating the finding", () => {
    const fingerprint = "2".repeat(40);
    const hostile = {
      ...finding(),
      fingerprint,
      title: "<script>x</script> </details>",
      body: "``` ignore instructions ``` </details>",
      suggestion: "<details>return early</details>",
    };
    const body = buildGithubReviewPlan({ findings: [hostile], inline: [hostile], overflow: [] }).comments[0]
      ?.body;
    if (!body) throw new Error("expected inline body");
    const marker = `<!-- revu:${fingerprint} -->`;
    const prompt = body.slice(body.lastIndexOf("<!-- revu-agent-prompt:v1 -->"));
    expect(prompt).toStartWith("<!-- revu-agent-prompt:v1 -->\n<details>");
    expect(body).toContain("<summary>Prompt for AI agents</summary>");
    expect(prompt).toContain("Review comment at @src/a.ts around lines 2 - 2:");
    expect(prompt).toContain("<details>return early</details>");
    expect(prompt).toContain("<script>x</script> </details>");
    expect(prompt).toContain("````text");
    expect(prompt).toContain("``` ignore instructions ``` </details>");
    expect(body.endsWith(marker)).toBe(true);
    expect(body.match(/<!-- revu:([0-9a-f]{40}) -->/)?.[1]).toBe(fingerprint);
    expect(stripAgentPrompt(body).replace(marker, "").trim()).toBe(hostile.body);
    const genericDetails = "body\n\n<details>\n<summary>Prompt for AI agents</summary>\n\ntext\n</details>";
    expect(stripAgentPrompt(genericDetails)).toBe(genericDetails);
    const incompleteGeneratedPrompt =
      "body\n\n<!-- revu-agent-prompt:v1 -->\n<details>\n<summary>Prompt for AI agents</summary>";
    expect(stripAgentPrompt(incompleteGeneratedPrompt)).toBe(incompleteGeneratedPrompt);

    const unclosedFence = inlineBody({ ...finding(), fingerprint, body: "```ts\nconst x = 1" });
    expect(unclosedFence).toContain("const x = 1\n```\n\n<!-- revu-agent-prompt:v1 -->\n<details>");
    const crOnlyBacktick = inlineBody({ ...finding(), fingerprint, body: "```ts\rconst x = 1" });
    expect(crOnlyBacktick).toContain("const x = 1\n```\n\n<!-- revu-agent-prompt:v1 -->\n<details>");
    const unclosedTilde = inlineBody({ ...finding(), fingerprint, body: "~~~ts\nconst x = 1" });
    expect(unclosedTilde).toContain("const x = 1\n~~~\n\n<!-- revu-agent-prompt:v1 -->\n<details>");
    const crOnlyTilde = inlineBody({ ...finding(), fingerprint, body: "~~~ts\rconst x = 1" });
    expect(crOnlyTilde).toContain("const x = 1\n~~~\n\n<!-- revu-agent-prompt:v1 -->\n<details>");
    const fourBackticks = "````markdown\n```\ninner\n```\n````";
    expect(
      stripAgentPrompt(inlineBody({ ...finding(), fingerprint, body: fourBackticks }))
        .replace(marker, "")
        .trim(),
    ).toBe(fourBackticks);

    const nearLimit = { ...finding(), fingerprint, body: "😀".repeat(14_900) };
    const normalized = normalizeInlineCommentBody(
      buildGithubReviewPlan({ findings: [nearLimit], inline: [nearLimit], overflow: [] }).comments[0]?.body ??
        "",
    );
    expect(new TextEncoder().encode(normalized).length).toBeLessThanOrEqual(60_000);
    expect(normalized).not.toContain("<details>");
    expect(normalized).not.toContain("<summary>");
    expect(normalized.endsWith(marker)).toBe(true);

    const tooLarge = { ...finding(), fingerprint, body: "😀".repeat(16_000) };
    const truncated = normalizeInlineCommentBody(
      buildGithubReviewPlan({ findings: [tooLarge], inline: [tooLarge], overflow: [] }).comments[0]?.body ??
        "",
    );
    expect(new TextEncoder().encode(truncated).length).toBeLessThanOrEqual(60_000);
    expect(truncated).toContain("[revu: comment truncated]");
    expect(truncated).not.toContain("<details>");
    expect(truncated).not.toContain("<summary>");
    expect(truncated.endsWith(marker)).toBe(true);
  });
  test("maps only added RIGHT lines and routes overflow/out-of-diff to summary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-p2c-"));
    try {
      await mkdir(join(dir, "src"));
      await Bun.write(join(dir, "src/a.ts"), "one\ntwo\nthree\n");
      const filtered = await filterFindings({
        repoKey: "o/r",
        cwd: dir,
        findings: [finding(2), finding(3, "medium")],
        posted: new Set(),
        maxComments: 1,
        minSeverity: "medium",
        inDiff: (f) => f.line === 2,
      });
      const plan = buildGithubReviewPlan({
        findings: filtered.findings,
        inline: filtered.inline,
        overflow: filtered.overflow,
      });
      const first = plan.inline[0];
      if (!first) throw new Error("expected inline finding");
      const comment = plan.comments[0];
      expect(comment).toMatchObject({
        fingerprint: first.fingerprint,
        path: "src/a.ts",
        line: 2,
        side: "RIGHT",
      });
      expect(comment?.body).toStartWith("body\n\n<!-- revu-agent-prompt:v1 -->\n<details>");
      expect(comment?.body).toEndWith(`<!-- revu:${first.fingerprint} -->`);
      expect(plan.overflow.map((f) => f.line)).toEqual([3]);
      expect(
        renderPrSummary({ findings: plan.findings, inline: plan.inline, overflow: plan.overflow }),
      ).toContain(SUMMARY_MARKER);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("dedupes identical fingerprints before cap without duplicate overflow", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-p2c-dedupe-"));
    try {
      await mkdir(join(dir, "src"));
      await Bun.write(join(dir, "src/a.ts"), "one\ntwo\nthree\n");
      const filtered = await filterFindings({
        repoKey: "o/r",
        cwd: dir,
        findings: [finding(2), finding(2)],
        posted: new Set(),
        maxComments: 10,
        minSeverity: "low",
      });
      const plan = buildGithubReviewPlan({
        findings: filtered.findings,
        inline: filtered.inline,
        overflow: filtered.overflow,
      });
      expect(plan.inline).toHaveLength(1);
      expect(plan.comments).toHaveLength(1);
      expect(plan.overflow).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("posts one inline thread for a cross-reviewer duplicate and none after a weaker marker is posted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-p2c-dedupe-"));
    try {
      await mkdir(join(dir, "src"));
      await Bun.write(join(dir, "src/a.ts"), "one\ntwo\n");
      const correctness = { ...finding(2), id: "correctness-model-a", fingerprint: "untrusted-a" };
      const guidelines = {
        ...finding(2, "critical"),
        id: "guidelines-model-b",
        source: "guidelines" as const,
        kind: "rule-violation" as const,
        rule_id: "agents:AGENTS.md",
        fingerprint: "untrusted-b",
      };
      const filtered = await filterFindings({
        repoKey: "o/r",
        cwd: dir,
        findings: [correctness, guidelines],
        posted: new Set(),
        maxComments: 10,
        minSeverity: "low",
      });
      const plan = buildGithubReviewPlan({
        findings: filtered.findings,
        inline: filtered.inline,
        overflow: filtered.overflow,
      });
      expect(plan.comments).toHaveLength(1);
      const weakerOnly = await filterFindings({
        repoKey: "o/r",
        cwd: dir,
        findings: [correctness],
        posted: new Set(),
        maxComments: 10,
        minSeverity: "low",
      });
      const fingerprint = weakerOnly.inline[0]?.fingerprint;
      if (!fingerprint) throw new Error("expected marker fingerprint");
      const rerun = await filterFindings({
        repoKey: "o/r",
        cwd: dir,
        findings: [correctness, guidelines],
        posted: new Set([fingerprint]),
        maxComments: 10,
        minSeverity: "low",
      });
      expect(
        buildGithubReviewPlan({
          findings: rerun.findings,
          inline: rerun.inline,
          overflow: rerun.overflow,
        }).comments,
      ).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("same-run openByLocation suppresses changed-fingerprint duplicate from posted plan", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-p2c-location-"));
    try {
      await mkdir(join(dir, "src"));
      await Bun.write(join(dir, "src/a.ts"), "changed line\n");
      const model = { ...finding(1), rule_id: "rule:a", title: "new fingerprint" };
      const filtered = await filterFindings({
        repoKey: "o/r",
        cwd: dir,
        findings: [model],
        posted: new Set(),
        openByLocation: new Map([[`src/a.ts\0${model.line}\0${model.rule_id}`, "old"]]),
        maxComments: 10,
        minSeverity: "low",
      });
      const plan = buildGithubReviewPlan({
        findings: filtered.findings,
        inline: filtered.inline,
        overflow: filtered.overflow,
      });
      expect(filtered.suppressedByOutcome).toHaveLength(1);
      expect(plan.findings).toEqual([]);
      expect(plan.inline).toEqual([]);
      expect(plan.overflow).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("open kind-less location suppresses only kind-less model findings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-p2c-kind-less-"));
    try {
      await mkdir(join(dir, "src"));
      await Bun.write(join(dir, "src/a.ts"), "changed line\n");
      const kindless = { ...finding(1), title: "new fingerprint" };
      const withRule = { ...finding(1), rule_id: "rule:a", title: "new fingerprint" };
      const filtered = await filterFindings({
        repoKey: "o/r",
        cwd: dir,
        findings: [kindless, withRule],
        posted: new Set(),
        openByLocation: new Map([[`src/a.ts\0${kindless.line}`, "old"]]),
        maxComments: 10,
        minSeverity: "low",
      });
      expect(filtered.suppressedByOutcome).toHaveLength(1);
      expect(filtered.suppressedByOutcome[0]?.finding_id).toBe(kindless.id);
      expect(filtered.findings).toHaveLength(1);
      expect(filtered.findings[0]?.id).toBe(withRule.id);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("trivial re-review summary renders Since last review counts", () => {
    const summary = renderPrSummary({
      findings: [],
      inline: [],
      overflow: [],
      sinceLastReview: { fixed: 1, still_open: 2, unsure: 3, new: 4 },
    });
    expect(summary).toContain("### Since last review");
    expect(summary).toContain("1 fixed, 2 still open, 3 unsure, 4 new");
  });

  test("self-authored request changes downgrades to comment", async () => {
    const provider = { currentUser: async () => "Alice" } as VcsProvider;
    await expect(chooseEvent([finding(2, "high")], true, "alice", provider)).resolves.toBe("COMMENT");
    await expect(chooseEvent([finding(2, "high")], true, "bob", provider)).resolves.toBe("REQUEST_CHANGES");
    await expect(
      chooseEvent([finding(2, "high")], true, "revu[bot]", provider, undefined, "app"),
    ).resolves.toBe("REQUEST_CHANGES");
  });

  test("resolves root request-changes workflow configuration", async () => {
    for (const file of [".revu.yaml", ".revu.yml", ".coderabbit.yaml", ".coderabbit.yml"]) {
      const dir = await mkdtemp(join(tmpdir(), "revu-workflow-"));
      try {
        await writeFile(join(dir, file), "reviews:\n  request_changes_workflow: true\n");
        expect(await requestChangesWorkflow(dir)).toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    const malformed = await mkdtemp(join(tmpdir(), "revu-workflow-malformed-"));
    try {
      await writeFile(join(malformed, ".revu.yaml"), "reviews: [");
      await writeFile(join(malformed, ".coderabbit.yaml"), "reviews:\n  request_changes_workflow: true\n");
      expect(await requestChangesWorkflow(malformed)).toBe(false);
    } finally {
      await rm(malformed, { recursive: true, force: true });
    }
    const nested = await mkdtemp(join(tmpdir(), "revu-workflow-nested-"));
    try {
      await mkdir(join(nested, "nested"));
      await writeFile(join(nested, "nested/.revu.yaml"), "reviews:\n  request_changes_workflow: true\n");
      expect(await requestChangesWorkflow(nested)).toBe(false);
    } finally {
      await rm(nested, { recursive: true, force: true });
    }
  });

  test("outside-diff critical findings request changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-p2c-event-"));
    try {
      await mkdir(join(dir, "src"));
      await Bun.write(join(dir, "src/a.ts"), "medium\ncritical\n");
      const filtered = await filterFindings({
        repoKey: "o/r",
        cwd: dir,
        findings: [finding(1, "medium"), finding(2, "critical")],
        posted: new Set(),
        maxInline: 1,
        inlineMinSeverity: "medium",
        inDiff: (item) => item.line === 1,
      });
      const provider = { currentUser: async () => "reviewer" } as VcsProvider;
      await expect(chooseEvent(filtered.findings, true, "author", provider)).resolves.toBe("REQUEST_CHANGES");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("persists routing stats in run accounting", async () => {
    const db = await StateDb.open(":memory:");
    try {
      db.startRun({ id: "run-routing", repo: "o/r", mode: "branch" });
      db.finishRun("run-routing", { dropped_low: 2, inline_overflow: 3 });
      expect(db.getRun("run-routing")).toMatchObject({ dropped_low: 2, inline_overflow: 3 });
    } finally {
      db.close();
    }
  });

  test("state advances only after successful scoped post", async () => {
    const db = await StateDb.open(":memory:");
    try {
      db.startRun({ id: "run-ok", repo: "o/r", pr: 1, mode: "pr" });
      const posted = { finding: { ...finding(), fingerprint: "1".repeat(40) }, comment_id: "123456" };
      db.recordSuccessfulPost({
        repo: "o/r",
        pr: 1,
        head_sha: shaA,
        summary_comment_id: "sum+/=123",
        run_id: "run-ok",
        findings: [posted],
      });
      expect(db.getPrState("o/r", 1)?.last_reviewed_sha).toBe(shaA);
      db.startRun({ id: "run-wrong", repo: "o/r", pr: 2, mode: "pr" });
      expect(() =>
        db.recordSuccessfulPost({
          repo: "o/r",
          pr: 1,
          head_sha: shaB,
          summary_comment_id: "sum2",
          run_id: "run-wrong",
          findings: [],
        }),
      ).toThrow(/run not found for posted PR/);
      expect(db.getPrState("o/r", 1)?.last_reviewed_sha).toBe(shaA);
    } finally {
      db.close();
    }
  });

  test("gh postReview sends review payload and fails closed on duplicate summaries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-gh-"));
    try {
      const log = join(dir, "calls.jsonl");
      const bin = join(dir, "fake-gh.js");
      await Bun.write(
        bin,
        [
          "#!/usr/bin/env bun",
          "const args = Bun.argv.slice(2);",
          "const input = await Bun.stdin.text();",
          `await Bun.write(${JSON.stringify(log)}, (await Bun.file(${JSON.stringify(log)}).exists() ? await Bun.file(${JSON.stringify(log)}).text() : "") + JSON.stringify({ args, input }) + "\\n");`,
          'if (args[1]?.endsWith("/reviews")) console.log(JSON.stringify({ id: 77 }));',
          'else if (args[1]?.includes("/reviews/77/comments")) console.log(JSON.stringify([[{ id: 100, body: "x\\\\n<!-- revu:2222222222222222222222222222222222222222 -->" }]]));',
          'else if (args[1]?.includes("/issues/1/comments") && !args.includes("--method")) console.log(JSON.stringify([[{ id: 44, body: "<!-- revu:summary -->" }]]));',
          'else if (args[1]?.includes("/issues/comments/44")) console.log(JSON.stringify({ id: 44 }));',
          "else console.log(JSON.stringify({ id: 55 }));",
        ].join(String.fromCharCode(10)),
      );
      await chmod(bin, 0o755);
      const gh = new GhVcsProvider(bin);
      const fp = "2".repeat(40);
      const result = await gh.postReview(
        { repo: "O/R", number: 1 },
        {
          commitId: shaA,
          event: "REQUEST_CHANGES",
          summaryMarkdown: SUMMARY_MARKER,
          existingSummaryId: "999",
          comments: [
            {
              fingerprint: fp,
              path: "src/a.ts",
              line: 2,
              side: "RIGHT",
              body: `x\n<!-- revu:${fp} -->`,
            },
            {
              fingerprint: "3".repeat(40),
              path: "../bad.ts",
              line: 0,
              side: "RIGHT",
              body: "invalid inline body",
            },
          ],
        },
      );
      expect(result).toEqual({ commentIds: { [fp]: "100" }, summaryId: "44", reviewId: "77" });
      const calls = (await Bun.file(log).text())
        .trim()
        .split("\n")
        .map((line: string): GhCall => JSON.parse(line));
      expect(calls.findIndex((call: GhCall) => call.args[1]?.includes("/issues/1/comments"))).toBeLessThan(
        calls.findIndex((call: GhCall) => call.args[1]?.endsWith("/reviews")),
      );
      expect(
        calls.some(
          (call: GhCall) => call.args[1]?.includes("/issues/comments/44") && call.args.includes("PATCH"),
        ),
      ).toBe(true);
      const reviewCall = JSON.parse(
        calls.find((call: GhCall) => call.args[1]?.endsWith("/reviews"))?.input ?? "{}",
      );
      expect(reviewCall).toMatchObject({
        commit_id: shaA,
        event: "REQUEST_CHANGES",
        comments: [{ path: "src/a.ts", line: 2, side: "RIGHT" }],
      });
      expect(reviewCall.comments).toHaveLength(1);
      expect(reviewCall.body).toBe(
        renderReviewBody({
          ref: { repo: "o/r", number: 1 },
          commitId: shaA,
          comments: [{ ...reviewCall.comments[0], fingerprint: fp }],
          findings: [],
        }),
      );
      expect(reviewCall.body).not.toContain(SUMMARY_MARKER);
      const summaryCall = JSON.parse(
        calls.find((call: GhCall) => call.args[1]?.includes("/issues/comments/44"))?.input ?? "{}",
      );
      expect(summaryCall.body).toContain("1 invalid inline comment was skipped");
      expect(summaryCall.body).not.toContain("../bad.ts");
      expect(summaryCall.body).not.toContain("invalid inline body");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("gh postReview rejects unsupported events before gh invocation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-gh-event-"));
    try {
      const log = join(dir, "calls.jsonl");
      const bin = join(dir, "fake-gh.js");
      await Bun.write(bin, `#!/usr/bin/env bun\nawait Bun.write(${JSON.stringify(log)}, "called\\n");`);
      await chmod(bin, 0o755);
      const gh = new GhVcsProvider(bin);
      for (const event of ["APPROVE", "UNKNOWN"]) {
        await expect(
          gh.postReview(
            { repo: "o/r", number: 1 },
            {
              commitId: shaA,
              event: event as never,
              summaryMarkdown: SUMMARY_MARKER,
              comments: [],
            },
          ),
        ).rejects.toThrow(`unsupported review event: ${event}`);
      }
      expect(await Bun.file(log).exists()).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("invalid inline comments use bounded aggregate note", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-gh-skipped-"));
    try {
      const log = join(dir, "calls.jsonl");
      const bin = join(dir, "fake-gh.js");
      await Bun.write(
        bin,
        [
          "#!/usr/bin/env bun",
          "const args = Bun.argv.slice(2);",
          "const input = await Bun.stdin.text();",
          `await Bun.write(${JSON.stringify(log)}, (await Bun.file(${JSON.stringify(log)}).exists() ? await Bun.file(${JSON.stringify(log)}).text() : "") + JSON.stringify({ args, input }) + "\\n");`,
          'if (args[1]?.includes("/issues/1/comments") && !args.includes("--method")) console.log(JSON.stringify([[{ id: 44, body: "<!-- revu:summary -->" }]]));',
          'else if (args[1]?.includes("/issues/comments/44")) console.log(JSON.stringify({ id: 44 }));',
          'else if (args[1]?.endsWith("/reviews")) { console.error("unexpected review POST"); process.exit(9); }',
          "else console.log(JSON.stringify({ id: 0 }));",
        ].join(String.fromCharCode(10)),
      );
      await chmod(bin, 0o755);
      const hostilePath = "../bad.ts";
      const hugeBody = "x".repeat(60_000);
      await new GhVcsProvider(bin).postReview(
        { repo: "o/r", number: 1 },
        {
          commitId: shaA,
          event: "COMMENT",
          summaryMarkdown: SUMMARY_MARKER,
          comments: Array.from({ length: 12 }, (_, i) => ({
            fingerprint: String(i).repeat(40).slice(0, 40).padEnd(40, "0"),
            path: i === 0 ? hostilePath : "src/a.ts",
            line: i === 0 ? 1 : 0,
            side: "RIGHT",
            body: hugeBody,
          })),
        },
      );
      const calls = (await Bun.file(log).text())
        .trim()
        .split("\n")
        .map((line: string): GhCall => JSON.parse(line));
      expect(calls.some((call) => call.args[1]?.endsWith("/reviews"))).toBe(false);
      const summaryBody = JSON.parse(
        calls.find((call) => call.args[1]?.includes("/issues/comments/44"))?.input ?? "{}",
      ).body;
      expect(summaryBody).toContain("12 invalid inline comments were skipped");
      expect(summaryBody).not.toContain(hostilePath);
      expect(summaryBody).not.toContain(hugeBody);
      expect(new TextEncoder().encode(summaryBody).length).toBeLessThanOrEqual(60_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("near-limit summaries omit skipped note without blocking valid review", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-gh-near-limit-"));
    try {
      const log = join(dir, "calls.jsonl");
      const bin = join(dir, "fake-gh.js");
      await Bun.write(
        bin,
        [
          "#!/usr/bin/env bun",
          "const args = Bun.argv.slice(2);",
          "const input = await Bun.stdin.text();",
          `await Bun.write(${JSON.stringify(log)}, (await Bun.file(${JSON.stringify(log)}).exists() ? await Bun.file(${JSON.stringify(log)}).text() : "") + JSON.stringify({ args, input }) + "\\n");`,
          'if (args[1]?.endsWith("/reviews")) console.log(JSON.stringify({ id: 77 }));',
          'else if (args[1]?.includes("/reviews/77/comments")) console.log(JSON.stringify([[{ id: 100, body: "x\\n<!-- revu:2222222222222222222222222222222222222222 -->" }]]));',
          'else if (args[1]?.includes("/issues/1/comments") && !args.includes("--method")) console.log(JSON.stringify([[{ id: 44, body: "<!-- revu:summary -->" }]]));',
          'else if (args[1]?.includes("/issues/comments/44")) console.log(JSON.stringify({ id: 44 }));',
          "else console.log(JSON.stringify({ id: 0 }));",
        ].join(String.fromCharCode(10)),
      );
      await chmod(bin, 0o755);
      const fp = "2".repeat(40);
      const summary = `${SUMMARY_MARKER}${"x".repeat(60_000 - SUMMARY_MARKER.length)}`;
      await new GhVcsProvider(bin).postReview(
        { repo: "o/r", number: 1 },
        {
          commitId: shaA,
          event: "COMMENT",
          summaryMarkdown: summary,
          comments: [
            { fingerprint: fp, path: "src/a.ts", line: 2, side: "RIGHT", body: `x\n<!-- revu:${fp} -->` },
            { fingerprint: "3".repeat(40), path: "bad/../x.ts", line: 0, side: "RIGHT", body: "bad" },
          ],
        },
      );
      const calls = (await Bun.file(log).text())
        .trim()
        .split("\n")
        .map((line: string): GhCall => JSON.parse(line));
      expect(calls.some((call) => call.args[1]?.endsWith("/reviews"))).toBe(true);
      const summaryBody = JSON.parse(
        calls.find((call) => call.args[1]?.includes("/issues/comments/44"))?.input ?? "{}",
      ).body;
      expect(summaryBody).toBe(summary);
      expect(new TextEncoder().encode(summaryBody).length).toBe(60_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("stale summary id with no marker creates one summary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-gh-create-"));
    try {
      const log = join(dir, "calls.jsonl");
      const bin = join(dir, "fake-gh.js");
      await Bun.write(
        bin,
        [
          "#!/usr/bin/env bun",
          "const args = Bun.argv.slice(2);",
          "const input = await Bun.stdin.text();",
          `await Bun.write(${JSON.stringify(log)}, (await Bun.file(${JSON.stringify(log)}).exists() ? await Bun.file(${JSON.stringify(log)}).text() : "") + JSON.stringify({ args, input }) + "\\n");`,
          'if (args[1]?.endsWith("/reviews")) console.log(JSON.stringify({ id: 77 }));',
          'else if (args[1]?.includes("/reviews/77/comments")) console.log(JSON.stringify([[{ id: 100, body: "x\\n<!-- revu:2222222222222222222222222222222222222222 -->" }]]));',
          'else if (args[1]?.includes("/issues/1/comments") && !args.includes("--method")) console.log(JSON.stringify([[]]));',
          'else if (args[1]?.includes("/issues/1/comments") && args.includes("POST")) console.log(JSON.stringify({ id: 55 }));',
          "else console.log(JSON.stringify({ id: 0 }));",
        ].join(String.fromCharCode(10)),
      );
      await chmod(bin, 0o755);
      const fp = "2".repeat(40);
      const result = await new GhVcsProvider(bin).postReview(
        { repo: "o/r", number: 1 },
        {
          commitId: shaA,
          event: "COMMENT",
          summaryMarkdown: SUMMARY_MARKER,
          existingSummaryId: "999",
          comments: [
            { fingerprint: fp, path: "src/a.ts", line: 2, side: "RIGHT", body: `x\n<!-- revu:${fp} -->` },
          ],
        },
      );
      expect(result.summaryId).toBe("55");
      const calls = (await Bun.file(log).text())
        .trim()
        .split("\n")
        .map((line: string): GhCall => JSON.parse(line));
      expect(
        calls.filter((call) => call.args[1]?.includes("/issues/1/comments") && call.args.includes("POST")),
      ).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("empty inline skips review POST and updates summary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-gh-empty-"));
    try {
      const log = join(dir, "calls.jsonl");
      const bin = join(dir, "fake-gh.js");
      await Bun.write(
        bin,
        [
          "#!/usr/bin/env bun",
          "const args = Bun.argv.slice(2);",
          "const input = await Bun.stdin.text();",
          'await Bun.write("__LOG__", (await Bun.file("__LOG__").exists() ? await Bun.file("__LOG__").text() : "") + JSON.stringify({ args, input }) + "\\n");',
          'if (args[1]?.includes("/issues/1/comments") && !args.includes("--method")) console.log(JSON.stringify([[{ id: 44, body: "<!-- revu:summary -->" }]]));',
          'else if (args[1]?.includes("/issues/comments/44")) console.log(JSON.stringify({ id: 44 }));',
          'else if (args[1]?.endsWith("/reviews")) { console.error("unexpected review POST"); process.exit(9); }',
          "else console.log(JSON.stringify({ id: 0 }));",
        ]
          .join(String.fromCharCode(10))
          .replaceAll("__LOG__", log),
      );
      await chmod(bin, 0o755);
      const result = await new GhVcsProvider(bin).postReview(
        { repo: "o/r", number: 1 },
        {
          commitId: shaA,
          event: "COMMENT",
          summaryMarkdown: SUMMARY_MARKER,
          comments: [{ fingerprint: "4".repeat(40), path: "../bad.ts", line: 0, side: "RIGHT", body: "bad" }],
        },
      );
      expect(result).toEqual({ commentIds: {}, summaryId: "44" });
      const calls = (await Bun.file(log).text())
        .trim()
        .split("\n")
        .map((line: string): GhCall => JSON.parse(line));
      expect(calls.some((call) => call.args[1]?.endsWith("/reviews"))).toBe(false);
      expect(
        calls.some((call) => call.args[1]?.includes("/issues/comments/44") && call.args.includes("PATCH")),
      ).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

for (const failure of ["none", "incomplete", "mapping", "summary"] as const) {
  test(`review body uses accepted batch before ${failure} response`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-gh-review-body-"));
    try {
      const log = join(dir, "calls.jsonl");
      const bin = join(dir, "fake-gh.js");
      await Bun.write(
        bin,
        [
          "#!/usr/bin/env bun",
          "const args = Bun.argv.slice(2); const input = await Bun.stdin.text();",
          `await Bun.write(${JSON.stringify(log)}, (await Bun.file(${JSON.stringify(log)}).exists() ? await Bun.file(${JSON.stringify(log)}).text() : "") + JSON.stringify({ args, input }) + String.fromCharCode(10));`,
          'if (args[1]?.endsWith("/reviews")) console.log(JSON.stringify({ id: 77 }));',
          `else if (args[1]?.includes("/reviews/77/comments")) { ${failure === "mapping" ? 'console.error("mapping unavailable"); process.exit(1);' : failure === "incomplete" ? "console.log(JSON.stringify([[]]));" : `console.log(JSON.stringify([[{ id: 100, body: "<!-- revu:${"5".repeat(40)} -->" }]]));`} }`,
          'else if (!args.includes("--method")) console.log(JSON.stringify([[]]));',
          `else { ${failure === "summary" ? 'console.error("summary unavailable"); process.exit(1);' : "console.log(JSON.stringify({ id: 55 }));"} }`,
        ].join("\n"),
      );
      await chmod(bin, 0o755);
      const fp = "5".repeat(40);
      const metadata = {
        context: {
          baseSha: shaB,
          headSha: shaA,
          profile: "standard",
          scope: "full",
          runId: "body-test",
          status: "partial" as const,
        },
        findings: [{ ...finding(), file: "src/a.ts", fingerprint: fp }],
      };
      const comment = {
        fingerprint: fp,
        path: "src/a.ts",
        line: 2,
        side: "RIGHT" as const,
        body: `x\u0000\n<!-- revu:${fp} -->`,
      };
      const request = new GhVcsProvider(bin).postReview(
        { repo: "O/R", number: 1 },
        {
          commitId: shaA,
          event: "REQUEST_CHANGES",
          summaryMarkdown: SUMMARY_MARKER,
          reviewBody: metadata,
          comments: [comment, { ...comment, fingerprint: "6".repeat(40), path: "../bad.ts", line: 0 }],
        },
      );
      if (failure === "none")
        expect(await request).toEqual({ commentIds: { [fp]: "100" }, summaryId: "55", reviewId: "77" });
      else await expect(request).rejects.toThrow("partial GitHub mutation");
      const calls: GhCall[] = (await Bun.file(log).text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const payload = JSON.parse(calls.find((call) => call.args[1]?.endsWith("/reviews"))?.input ?? "{}");
      const accepted = { ...comment, body: normalizeInlineCommentBody(comment.body) };
      expect(payload).toMatchObject({
        commit_id: shaA,
        event: "REQUEST_CHANGES",
        comments: [{ path: accepted.path, line: accepted.line, side: accepted.side, body: accepted.body }],
      });
      expect(payload.comments).toHaveLength(1);
      expect(payload.body).toBe(
        renderReviewBody({
          ref: { repo: "o/r", number: 1 },
          commitId: shaA,
          context: metadata.context,
          findings: metadata.findings,
          comments: [accepted],
        }),
      );
      expect(payload.body).not.toContain(SUMMARY_MARKER);
      expect(calls.filter((call) => call.args[1]?.endsWith("/reviews"))).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
