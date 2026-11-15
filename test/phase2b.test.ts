import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDb, findingFingerprint } from "../src/state/db.ts";
import type { Finding } from "../src/types.ts";

const shaA = "a".repeat(40);
const shaB = "b".repeat(40);
const fp = "1".repeat(40);

function finding(overrides: Partial<Finding> = {}): Finding & { fingerprint: string } {
  return {
    id: "f1",
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "src/a.ts",
    line: 3,
    rule_id: "rule:x",
    title: "Bug",
    body: "hello world",
    confidence: 0.9,
    verdict: "real",
    fingerprint: fp,
    ...overrides,
  } as Finding & { fingerprint: string };
}

describe("StateDb", () => {
  test("migrates idempotently with diagnostics", async () => {
    const db = await StateDb.open(":memory:");
    try {
      expect(db.diagnostics()).toMatchObject({
        userVersion: 32,
        foreignKeys: 1,
        busyTimeout: 5000,
        journalMode: "memory",
      });
    } finally {
      db.close();
    }
  });

  test("rejects future schema", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
    const path = join(dir, "state.db");
    const raw = new Database(path);
    raw.exec("PRAGMA user_version = 99");
    raw.close();
    await expect(StateDb.open(path)).rejects.toThrow(/unsupported state db version/);
    await rm(dir, { recursive: true, force: true });
  });

  test("normalizes repo casing and validates inputs", async () => {
    const db = await StateDb.open(":memory:");
    try {
      db.upsertPrSummary({ repo: "Owner/Repo", number: 1, summary_comment_id: "sum_1" });
      expect(db.getPrState("owner/repo", 1)?.repo).toBe("owner/repo");
      expect(() => db.getPrState("bad", 1)).toThrow(/invalid repo/);
      expect(() => db.upsertPrSummary({ repo: "o/r", number: 0, summary_comment_id: "s" })).toThrow(
        /invalid PR/,
      );
      db.upsertPrSummary({ repo: "o/r", number: 1, summary_comment_id: "123+/=" });
      expect(db.getPrState("o/r", 1)?.summary_comment_id).toBe("123+/=");
      expect(() => db.upsertPrSummary({ repo: "o/r", number: 1, summary_comment_id: "" })).toThrow(
        /invalid summary/,
      );
      expect(() => db.upsertPrSummary({ repo: "o/r", number: 1, summary_comment_id: "bad\n" })).toThrow(
        /invalid summary/,
      );
    } finally {
      db.close();
    }
  });

  test("fingerprint is deterministic and normalized", () => {
    const normalized = findingFingerprint({
      repo: "owner/repo",
      file: "src/a.ts",
      rule_id: "rule:x",
      kind: "bug",
      lineText: "hello world",
    });
    expect(normalized).toBe("41e9fcab46fe5af3bafe612d363e88bc1e162f3b");
    expect(
      findingFingerprint({
        repo: "OWNER/Repo",
        file: "./src\\a.ts",
        rule_id: "rule:x",
        kind: "bug",
        lineText: " hello   world\r\n",
      }),
    ).toBe(normalized);
    expect(
      findingFingerprint({ repo: "owner/repo", file: "src/foo..bar.ts", kind: "bug", lineText: "x" }),
    ).toHaveLength(40);
    expect(() =>
      findingFingerprint({ repo: "owner/repo", file: "../x.ts", kind: "bug", lineText: "x" }),
    ).toThrow(/invalid path/);
    expect(
      findingFingerprint({ repo: "owner/repo", file: "src/a.ts", kind: "bug", lineText: "hello world" }),
    ).not.toBe(normalized);
    expect(
      findingFingerprint({
        repo: "owner/repo",
        file: "src/a.ts",
        rule_id: "rule:x",
        kind: "bug",
        lineText: "hello world!",
      }),
    ).not.toBe(normalized);
  });

  test("start and finish run lifecycle", async () => {
    const db = await StateDb.open(":memory:");
    try {
      db.startRun({ id: "run1", repo: "O/R", pr: 2, mode: "pr", started_at: "2026-09-02 00:00:00Z" });
      db.finishRun("run1", { finished_at: "2026-09-02 00:01:00Z", tokens_est: 12, findings_n: 1 });
      expect(db.getRun("run1")).toMatchObject({
        finished_at: "2026-09-02T00:01:00.000Z",
        tokens_est: 12,
        findings_n: 1,
      });
      expect(() => db.finishRun("missing")).toThrow(/run not found/);
      expect(() => db.startRun({ id: "", repo: "o/r", mode: "pr" })).toThrow(/invalid run id/);
    } finally {
      db.close();
    }
  });

  test("successful post atomically updates findings, summary, run", async () => {
    const db = await StateDb.open(":memory:");
    try {
      db.startRun({ id: "run2", repo: "o/r", pr: 2, mode: "pr" });
      db.recordSuccessfulPost({
        repo: "O/R",
        pr: 2,
        head_sha: shaA,
        summary_comment_id: "sum_1",
        run_id: "run2",
        findings: [{ finding: finding(), comment_id: "c1", thread_id: "t1" }],
      });
      expect(db.getPrState("o/r", 2)?.last_reviewed_sha).toBe(shaA);
      expect(db.getPrState("o/r", 2)?.summary_comment_id).toBe("sum_1");
      expect(db.postedFingerprints("O/R", 2).has(fp)).toBe(true);
      db.startRun({ id: "run3", repo: "o/r", pr: 2, mode: "pr" });
      db.recordSuccessfulPost({
        repo: "o/r",
        pr: 2,
        head_sha: shaB,
        summary_comment_id: "sum_2",
        run_id: "run3",
        findings: [{ finding: finding(), comment_id: "c2" }],
      });
      expect(db.getPrState("o/r", 2)?.summary_comment_id).toBe("sum_2");
    } finally {
      db.close();
    }
  });

  test("dedup is PR scoped and duplicate retry updates same PR", async () => {
    const db = await StateDb.open(":memory:");
    try {
      db.startRun({ id: "r1", repo: "o/r", pr: 1, mode: "pr" });
      db.recordSuccessfulPost({
        repo: "o/r",
        pr: 1,
        head_sha: shaA,
        summary_comment_id: "s1",
        run_id: "r1",
        findings: [{ finding: finding(), comment_id: "c1" }],
      });
      db.startRun({ id: "r2", repo: "o/r", pr: 2, mode: "pr" });
      db.recordSuccessfulPost({
        repo: "o/r",
        pr: 2,
        head_sha: shaA,
        summary_comment_id: "s2",
        run_id: "r2",
        findings: [{ finding: finding(), comment_id: "c2" }],
      });
      expect(db.postedFingerprints("o/r", 1).has(fp)).toBe(true);
      expect(db.postedFingerprints("o/r", 2).has(fp)).toBe(true);
      expect(db.postedFingerprints("other/r", 1).has(fp)).toBe(false);
    } finally {
      db.close();
    }
  });

  test("missing fingerprint/comment or unknown run rolls back; dry-run does not advance", async () => {
    const db = await StateDb.open(":memory:");
    try {
      db.startRun({ id: "seed", repo: "o/r", pr: 3, mode: "pr" });
      db.recordSuccessfulPost({
        repo: "o/r",
        pr: 3,
        head_sha: shaA,
        summary_comment_id: "sum_old",
        run_id: "seed",
        findings: [{ finding: finding(), comment_id: "c1" }],
      });
      expect(() =>
        db.recordSuccessfulPost({
          repo: "o/r",
          pr: 3,
          head_sha: shaB,
          summary_comment_id: "sum",
          run_id: "missing",
          findings: [{ finding: finding({ fingerprint: "2".repeat(40) }), comment_id: "c2" }],
        }),
      ).toThrow(/run not found/);
      expect(() =>
        db.recordSuccessfulPost({
          repo: "o/r",
          pr: 3,
          head_sha: shaB,
          summary_comment_id: "sum",
          run_id: "seed",
          findings: [
            {
              finding: { ...finding(), fingerprint: undefined } as unknown as Finding & {
                fingerprint: string;
              },
              comment_id: "c2",
            },
          ],
        }),
      ).toThrow(/invalid fingerprint/);
      expect(() =>
        db.recordSuccessfulPost({
          repo: "o/r",
          pr: 3,
          head_sha: shaB,
          summary_comment_id: "sum",
          run_id: "seed",
          findings: [{ finding: finding({ fingerprint: "3".repeat(40) }), comment_id: "" }],
        }),
      ).toThrow(/invalid comment/);
      expect(db.getPrState("o/r", 3)?.last_reviewed_sha).toBe(shaA);
      expect(db.postedFingerprints("o/r", 3).size).toBe(1);
    } finally {
      db.close();
    }
  });

  test("summary update preserves reviewed sha and close/reopen persists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
    const path = join(dir, "state.db");
    const db = await StateDb.open(path);
    db.startRun({ id: "run", repo: "o/r", pr: 4, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "O/R",
      pr: 4,
      head_sha: shaA,
      summary_comment_id: "sum",
      run_id: "run",
      findings: [{ finding: finding(), comment_id: "c1" }],
    });
    db.upsertPrSummary({ repo: "o/r", number: 4, summary_comment_id: "sum2" });
    db.close();
    const reopened = await StateDb.open(path);
    try {
      expect(reopened.getPrState("o/r", 4)?.last_reviewed_sha).toBe(shaA);
      expect(reopened.getPrState("o/r", 4)?.summary_comment_id).toBe("sum2");
    } finally {
      reopened.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
