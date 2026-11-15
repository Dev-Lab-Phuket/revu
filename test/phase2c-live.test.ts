import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPrReview } from "../src/cli/pr.ts";
import { ConfigSchema } from "../src/config.ts";
import { preparePrInput } from "../src/input/pr.ts";
import { SUMMARY_MARKER } from "../src/output/summary.ts";
import type { RunOptions, RunResult, Runner } from "../src/runner/runner.ts";
import { parseFindings } from "../src/stages/review.ts";
import { StateDb } from "../src/state/db.ts";
import type { Finding } from "../src/types.ts";
import { GhVcsProvider } from "../src/vcs/gh.ts";

const liveTest = process.env.REVU_LIVE_POST === "1" ? test : test.skip;
const scratchPrefix = "example-owner/revu-phase2-scratch-";

type GhComment = { id: number; path?: string; line?: number; side?: string; body: string };
type GhReview = { id: number; body: string; state: string };
type Selection = { file: string; line: number; text: string; rule_id: string };

test("correctness runner output carries lenses wrapper before findings JSON", () => {
  const findings = liveFindings([
    { file: "src/a.ts", line: 1, text: "one", rule_id: "live-phase2c-1" },
    { file: "src/a.ts", line: 2, text: "two", rule_id: "live-phase2c-2" },
  ]);
  expect(
    parseFindings(correctnessOutput("## Role instructions: correctness", JSON.stringify(findings))),
  ).toHaveLength(2);
});
liveTest(
  "Phase 2C live posting is idempotent on scratch PR",
  async () => {
    const repo = requireEnv("REVU_LIVE_REPO");
    if (!repo.startsWith(scratchPrefix)) throw new Error(`refusing non-scratch repo: ${repo}`);
    const pr = positiveInt(requireEnv("REVU_LIVE_PR"), "REVU_LIVE_PR");
    const expectedHead = process.env.REVU_LIVE_HEAD?.trim();
    const root = await mkdtemp(join(tmpdir(), "revu-p2c-live-"));
    const clone = join(root, "repo");
    const dbPath = join(root, "state.sqlite");
    let state: StateDb | undefined;
    try {
      const gh = new GhVcsProvider();
      const repoInfo = await ghJson<{ private: boolean }>(["api", `repos/${repo}`]);
      expect(repoInfo.private).toBe(true);
      const prInfo = await gh.prInfo({ repo, number: pr });
      const prRaw = await ghJson<{ state: string }>(["api", `repos/${repo}/pulls/${pr}`]);
      expect(prRaw.state).toBe("open");
      if (expectedHead) expect(prInfo.head_sha).toBe(expectedHead.toLowerCase());
      expect((await gh.currentUser()).toLowerCase()).toBe(prInfo.author.toLowerCase());

      await ghRun(["repo", "clone", repo, clone, "--", "--quiet"]);
      const prepared = await preparePrInput(clone, { repo, number: pr }, gh, { full: true });
      const selections = await selectAddedLines(prepared.cwd, prepared.hunks);
      await prepared.cleanup();
      const runner = new LiveRunner(selections);
      state = await StateDb.open(dbPath);
      const config = ConfigSchema.parse({
        review: { min_severity: "medium", max_comments: 3, reviewers: ["correctness"], doc_inline_tokens: 1 },
        hindsight: { enabled: false },
        repos: [{ path: clone, post: false }],
      });

      const beforeInline = await inlineComments(repo, pr);
      const beforeReviews = await reviews(repo, pr);
      const beforeSummaries = await summaryComments(repo, pr);
      expect(beforeReviews).toHaveLength(0);
      expect(beforeSummaries).toHaveLength(0);

      const run1 = await runPrReview({
        number: pr,
        repo: clone,
        post: true,
        dryRun: false,
        full: true,
        config,
        runner,
        provider: gh,
        state,
      });
      expect(run1).toMatchObject({ posted: true, inline: 2, overflow: 0 });
      const after1Inline = await inlineComments(repo, pr);
      const run1New = markerDelta(beforeInline, after1Inline, selections);
      expect(run1New).toHaveLength(2);
      for (const comment of run1New) {
        expect(comment.side).toBe("RIGHT");
        expect(selections.some((s) => s.file === comment.path && s.line === comment.line)).toBe(true);
      }
      const after1Summaries = await summaryComments(repo, pr);
      const after1Reviews = await reviews(repo, pr);
      expect(after1Reviews).toHaveLength(1);
      expect(after1Summaries).toHaveLength(1);
      assertDb(dbPath, repo, pr, prInfo.head_sha, 2, 1);

      const run2 = await runPrReview({
        number: pr,
        repo: clone,
        post: true,
        dryRun: false,
        full: true,
        config,
        runner,
        provider: gh,
        state,
      });
      expect(run2).toMatchObject({ posted: true, inline: 0 });
      const after2Inline = await inlineComments(repo, pr);
      const after2Reviews = await reviews(repo, pr);
      expect(after2Reviews.map((r) => r.id)).toEqual(after1Reviews.map((r) => r.id));
      expect(markerDelta(after1Inline, after2Inline, selections)).toHaveLength(0);
      const after2Summaries = await summaryComments(repo, pr);
      expect(after2Summaries.map((c) => c.id)).toEqual(after1Summaries.map((c) => c.id));
      expect(after2Summaries).toHaveLength(1);
      assertDb(dbPath, repo, pr, prInfo.head_sha, 2, 2);
    } finally {
      state?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);

class LiveRunner implements Runner {
  readonly name = "live-fixture";
  constructor(private readonly selections: Selection[]) {}
  async run(opts: RunOptions): Promise<RunResult> {
    const findings = liveFindings(this.selections);
    for (const finding of findings) {
      const line = (await Bun.file(join(opts.cwd, finding.file)).text()).split(/\r?\n/)[finding.line - 1];
      if (!line) throw new Error(`fixture line missing: ${finding.file}:${finding.line}`);
    }
    return {
      text: correctnessOutput(opts.prompt, JSON.stringify(findings)),
      tokens_est: 1,
      steps: 1,
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    };
  }
  async check(): Promise<{ ok: boolean; detail: string }> {
    return { ok: true, detail: "mock" };
  }
}

function correctnessOutput(prompt: string, text: string): string {
  return prompt.includes("## Role instructions: correctness")
    ? `<!-- lenses -->
contracts: checked, none
lifecycle: checked, none
error flow: checked, none
placeholders/drift: checked, none
persistence: checked, none
concurrency/ordering: checked, none
inputs and boundaries: checked, none
<!-- /lenses -->
${text}`
    : text;
}
function liveFindings(selections: Selection[]): Finding[] {
  const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
  return selections.map((s, index) => ({
    id: ids[index] ?? crypto.randomUUID(),
    source: "correctness",
    kind: "bug",
    severity: "medium",
    file: s.file,
    line: s.line,
    title: `Live fixture ${index + 1}`,
    body: `Live Phase2C fixture on ${s.file}:${s.line}`,
    rule_id: s.rule_id,
    confidence: 1,
    verdict: "real",
  }));
}

async function selectAddedLines(
  cwd: string,
  hunks: { file: string; added_lines: number[] }[],
): Promise<Selection[]> {
  const out: Selection[] = [];
  for (const hunk of hunks) {
    if (!hunk.file || hunk.file.startsWith("/") || hunk.file.includes("..")) continue;
    const file = Bun.file(join(cwd, hunk.file));
    if (!(await file.exists())) continue;
    const lines = (await file.text()).split(/\r?\n/);
    for (const line of hunk.added_lines) {
      const text = lines[line - 1];
      if (!text?.trim()) continue;
      out.push({ file: hunk.file, line, text, rule_id: `live-phase2c-${out.length + 1}` });
      if (out.length === 2) return out;
    }
  }
  throw new Error("need at least two nonempty added text lines in PR diff");
}

function markerDelta(before: GhComment[], after: GhComment[], selections: Selection[]): GhComment[] {
  const old = new Set(before.map((c) => c.id));
  return after.filter(
    (c) =>
      !old.has(c.id) &&
      selections.some((s) => c.body.includes("<!-- revu:") && c.path === s.file && c.line === s.line),
  );
}

async function inlineComments(repo: string, pr: number): Promise<GhComment[]> {
  return ghJson<GhComment[]>(["api", `repos/${repo}/pulls/${pr}/comments`, "--paginate"]);
}
async function reviews(repo: string, pr: number): Promise<GhReview[]> {
  return ghJson<GhReview[]>(["api", `repos/${repo}/pulls/${pr}/reviews`, "--paginate"]);
}
async function summaryComments(repo: string, pr: number): Promise<GhComment[]> {
  const comments = await ghJson<GhComment[]>(["api", `repos/${repo}/issues/${pr}/comments`, "--paginate"]);
  return comments.filter((c) => c.body.includes(SUMMARY_MARKER));
}

function assertDb(
  path: string,
  repo: string,
  pr: number,
  head: string,
  fingerprints: number,
  finishedRuns: number,
): void {
  const db = new Database(path, { readonly: true });
  try {
    expect(db.query("SELECT last_reviewed_sha FROM prs WHERE repo = ? AND number = ?").get(repo, pr)).toEqual(
      { last_reviewed_sha: head },
    );
    expect(
      (
        db.query("SELECT count(*) AS n FROM findings WHERE repo = ? AND pr = ?").get(repo, pr) as {
          n: number;
        }
      ).n,
    ).toBe(fingerprints);
    expect(
      (
        db
          .query("SELECT count(*) AS n FROM runs WHERE repo = ? AND pr = ? AND finished_at IS NOT NULL")
          .get(repo, pr) as { n: number }
      ).n,
    ).toBe(finishedRuns);
  } finally {
    db.close();
  }
}

async function ghJson<T>(args: string[]): Promise<T> {
  return JSON.parse(await ghRun(args)) as T;
}
async function ghRun(args: string[]): Promise<string> {
  const proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`gh ${args.join(" ")} failed: ${stderr || stdout}`);
  return stdout.trimEnd();
}
function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} required when REVU_LIVE_POST=1`);
  return value;
}
function positiveInt(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
}
