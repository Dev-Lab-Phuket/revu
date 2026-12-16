import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runFixCheckStage } from "../../../src/stages/fixcheck.ts";

const root = resolve(import.meta.dir, "../../..");
const pinned = ["src", "agents", "prompts", "package.json", "bun.lock"];
const revision = "9edfdfb73dab85e739a73b6014fbc1b9e6d36574";
assert.equal(Bun.spawnSync(["git", "diff", "--quiet", revision, "--", ...pinned], { cwd: root }).exitCode, 0);
assert.equal(Bun.spawnSync(["git", "ls-files", "--others", "--exclude-standard", "--", ...pinned], { cwd: root }).stdout.length, 0);
const repo = "owner/repo";
const fingerprint = "a".repeat(40);
const results: Record<string, unknown> = {};
for (const name of ["unchanged", "moved", "unsure", "no-thread", "listing-failed", "fixed", "lease-held", "manual"]) {
  const box = await mkdtemp(join(tmpdir(), "revu-fixcheck-reference-"));
  try {
    const home = join(box, "home");
    await mkdir(home);
    const env = { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: home, XDG_CONFIG_HOME: home,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
    const git = (...args: string[]) => {
      const out = Bun.spawnSync(["git", ...args], { cwd: box, env });
      assert.equal(out.exitCode, 0, out.stderr.toString());
      return out.stdout.toString().trim();
    };
    git("init", "-qb", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    await writeFile(join(box, "source.txt"), "one\nflagged\nthree\n");
    git("add", "source.txt");
    git("commit", "-qm", "before");
    const oldSha = git("rev-parse", "HEAD");
    if (name === "moved") git("mv", "source.txt", "renamed.txt");
    else if (name === "fixed" || name === "manual") git("rm", "source.txt");
    else {
      await writeFile(join(box, "other.txt"), "separate change\n");
      git("add", "other.txt");
    }
    git("commit", "-qm", "after");
    const newSha = git("rev-parse", "HEAD");
    const old = name === "unsure" ? "b".repeat(40) : oldSha;
    const finding = { fingerprint, comment_id: "2", thread_id: "thread-1", file: "source.txt", line: 2,
      rule_id: null, severity: "medium", current_sha: old, current_line: 2, current_path: "source.txt", outcome: "open" };
    const provider = {
      async listThreads() {
        if (name === "listing-failed") throw new Error("fixture listing denied");
        return { status: "ok", threads: name === "no-thread" ? [] : [{ id: "thread-1", fingerprint, resolved: false,
          viewer_can_resolve: name !== "manual", file: "source.txt", line: 2,
          comments: [{ id: "comment-1", body: `Original issue\n\n<!-- revu:${fingerprint} -->`, author: "revu[bot]", created_at: "2026-01-01T00:00:00Z" }] }] };
      },
      async originalRefExcerpt() { return { status: "ok", text: "one\nflagged\nthree", start_line: 1, end_line: 3 }; },
      async reply() { throw new Error("read-only reference fixture"); },
      async resolveThread() { throw new Error("read-only reference fixture"); },
    };
    let attempts = 0;
    const runner = { async run() {
      attempts++;
      assert.equal(name, "moved");
      return { text: JSON.stringify([{ id: fingerprint, status: "moved", line: 2, reason: "file renamed",
        reason_source: "repository", evidence_claims: [], documentation: [] }]), tokens_est: 1, steps: 1,
        usage: { input: 1, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 } };
    } };
    const result = await runFixCheckStage({ repo, repoPath: box, ref: { repo, number: 7 }, prNumber: 7,
      oldSha, newSha, verify: true, shouldApplyEffects: false, expectedBotLogin: "revu[bot]", openFindings: [finding],
      state: { lookupFeedbackState: () => finding }, provider, runner, model: "fixture/verifier",
    } as unknown as Parameters<typeof runFixCheckStage>[0]);
    assert.equal(attempts, name === "moved" ? 1 : 0, name);
    assert.equal(result.outcomes.length, 1, name);
    assert.equal(result.outcomes[0].fingerprint, fingerprint, name);
    const { status, reason, file, line } = result.outcomes[0];
    results[name] = { status, reason, file, line };
  } finally {
    await rm(box, { recursive: true, force: true });
  }
}
await writeFile(join(root, "crates/revu/tests/golden/pr_fixcheck/classification.json"), `${JSON.stringify(results, null, 2)}\n`);
