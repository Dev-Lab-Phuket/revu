import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ScanFindingInput, StateDb } from "../src/state/db.ts";

const fingerprint = "a".repeat(40);
const head = "b".repeat(40);
const blob = "c".repeat(40);
const now = "2026-01-02T03:04:05.000Z";

function finding(overrides: Partial<ScanFindingInput> = {}): ScanFindingInput {
  return {
    repo: "owner/name",
    fingerprint,
    run_id: "scan-1",
    head_sha: head,
    original_path: "src/original.ts",
    original_blob: blob,
    original_line: 3,
    original_end_line: 4,
    current_path: "src/current.ts",
    current_blob: blob,
    current_line: 5,
    current_end_line: 6,
    rule_id: "scan:rule",
    source: "correctness",
    kind: "bug",
    severity: "high",
    title: "title",
    body: "body",
    suggestion: "suggestion",
    confidence: 0.9,
    verdict: "real",
    owner: "@owner",
    owner_source: "codeowners",
    now,
    ...overrides,
  };
}

test("scan state schema migrates idempotently and keeps scan runs separate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-scan-state-"));
  const path = join(dir, "state.db");
  try {
    const db = await StateDb.open(path);
    db.startRun({ id: "scan-1", repo: "owner/name", mode: "scan", started_at: now });
    expect(db.getRun("scan-1")).toMatchObject({ mode: "scan", pr: null });
    const raw = (db as unknown as { db: Database }).db;
    expect(raw.query("PRAGMA table_info(scan_findings)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "id", pk: 1 }),
        expect.objectContaining({ name: "original_blob", notnull: 1 }),
        expect.objectContaining({ name: "current_blob", notnull: 1 }),
        expect.objectContaining({ name: "issue_url", notnull: 0 }),
      ]),
    );
    expect(raw.query("PRAGMA index_list(scan_findings)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "scan_findings_repo_status_idx" }),
        expect.objectContaining({ name: "scan_findings_last_run_idx" }),
        expect.objectContaining({ name: "scan_findings_current_location_idx" }),
      ]),
    );
    db.upsertScanFinding(finding());
    db.close();

    const legacy = new Database(path);
    legacy.exec("DROP TABLE scan_leases; DROP TABLE scan_findings; PRAGMA user_version = 30");
    legacy.close();
    const migrated = await StateDb.open(path);
    expect(migrated.diagnostics().userVersion).toBe(32);
    expect(migrated.listScanFindings("owner/name")).toEqual([]);
    migrated.close();
    const reopened = await StateDb.open(path);
    expect(reopened.diagnostics().userVersion).toBe(32);
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scan findings upsert, filter, fix, reappearance, and issue lifecycle", async () => {
  const db = await StateDb.open(":memory:");
  try {
    const created = db.upsertScanFinding(finding());
    const updated = db.upsertScanFinding(
      finding({
        run_id: "scan-2",
        head_sha: "d".repeat(40),
        original_path: "src/ignored.ts",
        original_blob: "d".repeat(40),
        original_line: 99,
        original_end_line: 100,
        current_path: "src/moved.ts",
        current_blob: "d".repeat(40),
        current_line: 8,
        current_end_line: 9,
        title: "updated",
        now: "2026-01-03T03:04:05.000Z",
      }),
    );
    expect(updated).toMatchObject({
      id: created.id,
      first_run_id: "scan-1",
      first_seen_head: head,
      original_path: "src/original.ts",
      original_blob: blob,
      original_line: 3,
      last_run_id: "scan-2",
      current_path: "src/moved.ts",
      current_line: 8,
      title: "updated",
    });
    expect(
      db.updateScanFindingIssue(
        "owner/name",
        fingerprint,
        { number: 12, url: "https://example.test/12", state: "open" },
        now,
      ),
    ).toBe(true);
    expect(
      db.markScanFindingFixed(
        "owner/name",
        fingerprint,
        "scan-3",
        "e".repeat(40),
        "2026-01-04T03:04:05.000Z",
      ),
    ).toEqual({
      exists: true,
      changed: true,
    });
    const fixed = db.listScanFindings("owner/name", "fixed")[0];
    expect(fixed).toMatchObject({ status: "fixed", issue_number: 12, issue_state: "open" });
    expect(
      db.markScanFindingFixed(
        "owner/name",
        fingerprint,
        "scan-4",
        "f".repeat(40),
        "2026-01-05T03:04:05.000Z",
      ),
    ).toEqual({
      exists: true,
      changed: false,
    });
    const reopened = db.upsertScanFinding(
      finding({ run_id: "scan-5", head_sha: "1".repeat(40), now: "2026-01-06T03:04:05.000Z" }),
    );
    expect(reopened).toMatchObject({
      status: "open",
      fixed_at: null,
      issue_number: 12,
      issue_url: "https://example.test/12",
      issue_state: "open",
    });
    db.upsertScanFinding(finding({ fingerprint: "2".repeat(40), current_path: "z.ts", current_line: 1 }));
    db.upsertScanFinding(finding({ repo: "other/name", current_path: "a.ts", current_line: 1 }));
    expect(db.listOpenScanFindings("owner/name").map((row) => row.current_path)).toEqual([
      "src/current.ts",
      "z.ts",
    ]);
    expect(db.listScanFindings("owner/name", "fixed")).toEqual([]);
    expect(db.listScanFindings("other/name")).toHaveLength(1);
    expect(
      (db as unknown as { db: Database }).db
        .query("SELECT count(*) AS count FROM scan_findings WHERE repo = ? AND fingerprint = ?")
        .get("owner/name", fingerprint),
    ).toEqual({ count: 1 });
  } finally {
    db.close();
  }
});

test("lists bounded fixed findings with open linked issues", async () => {
  const db = await StateDb.open(":memory:");
  try {
    for (const [index, issueState] of ["open", "open", "closed", "open"].entries()) {
      const value = (index + 1).toString().repeat(40);
      db.upsertScanFinding(finding({ fingerprint: value, run_id: `scan-${index}` }));
      if (index !== 3)
        db.updateScanFindingIssue(
          "owner/name",
          value,
          { number: index + 1, url: `https://example.test/${index + 1}`, state: issueState },
          now,
        );
      db.markScanFindingFixed("owner/name", value, `fixed-${index}`, head, now);
    }
    expect(db.listFixedScanFindingsWithOpenIssues("owner/name", 1).map((row) => row.fingerprint)).toEqual([
      "1".repeat(40),
    ]);
    expect(db.listFixedScanFindingsWithOpenIssues("owner/name", 100).map((row) => row.fingerprint)).toEqual([
      "1".repeat(40),
      "2".repeat(40),
    ]);
    expect(() => db.listFixedScanFindingsWithOpenIssues("owner/name", 101)).toThrow(
      "invalid scan fixed issue limit",
    );
  } finally {
    db.close();
  }
});

test("scan state preserves multiline finding bodies and rejects NUL", async () => {
  const db = await StateDb.open(":memory:");
  const body = "# Finding\n\rDetails\twith tab";
  const suggestion = "replace this\nwith this\r\tand preserve it";
  try {
    db.upsertScanFinding(finding({ body, suggestion }));
    expect(db.listOpenScanFindings("owner/name")[0]).toMatchObject({ body, suggestion });
    expect(() => db.upsertScanFinding(finding({ body: "bad\0body" }))).toThrow("invalid finding body");
  } finally {
    db.close();
  }
});

test("scan lease renewals require owner and extend the active lease", async () => {
  const db = await StateDb.open(":memory:");
  const renewed = "2026-01-02T03:04:06.000Z";
  try {
    const raw = (db as unknown as { db: Database }).db;
    expect(db.renewScanLease("owner/name", "missing", now)).toBe(false);
    expect(db.acquireScanLease("owner/name", "one", head, now, 1_000)).toBe(true);
    expect(db.renewScanLease("owner/name", "two", renewed)).toBe(false);
    expect(raw.query("SELECT renewed_at FROM scan_leases WHERE repo = ?").get("owner/name")).toEqual({
      renewed_at: now,
    });
    expect(db.renewScanLease("owner/name", "one", renewed)).toBe(true);
    expect(raw.query("SELECT renewed_at FROM scan_leases WHERE repo = ?").get("owner/name")).toEqual({
      renewed_at: renewed,
    });
    expect(db.acquireScanLease("owner/name", "two", head, renewed, 1_000)).toBe(false);
    expect(db.acquireScanLease("owner/name", "two", head, "2026-01-02T03:04:07.001Z", 1_000)).toBe(true);
    expect(db.releaseScanLease("owner/name", "one")).toBe(false);
    expect(db.releaseScanLease("owner/name", "two")).toBe(true);
    expect(db.acquireScanLease("other/name", "one", head, now, 7 * 24 * 60 * 60 * 1000)).toBe(true);
    expect(() => db.acquireScanLease("other/name", "two", head, now, 7 * 24 * 60 * 60 * 1000 + 1)).toThrow(
      "invalid scan lease TTL",
    );
  } finally {
    db.close();
  }
});

test("scan schema checker rejects missing indexes and required columns", async () => {
  for (const malformed of [false, true]) {
    const db = await StateDb.open(":memory:");
    try {
      const raw = (db as unknown as { db: Database }).db;
      raw.exec("DROP INDEX scan_findings_current_location_idx");
      if (malformed) {
        raw.exec("CREATE INDEX scan_findings_current_location_idx ON scan_findings(current_path)");
        raw.exec("ALTER TABLE scan_findings DROP COLUMN current_blob");
      }
      expect(() => (db as unknown as { verifySchema(): void }).verifySchema()).toThrow(
        malformed
          ? "missing scan_findings current_blob column"
          : "missing scan_findings scan_findings_current_location_idx",
      );
    } finally {
      db.close();
    }
  }
});

test("scan state keeps repository identities and local findings isolated", async () => {
  const db = await StateDb.open(":memory:");
  try {
    const raw = (db as unknown as { db: Database }).db;
    raw.run("INSERT INTO prs(repo, number, updated_at) VALUES (?, ?, ?)", ["owner/name", 0, now]);
    raw.run(
      "INSERT INTO findings(fingerprint, repo, pr, file, line, severity, comment_id, posted_at) VALUES (?, ?, 0, ?, ?, ?, ?, ?)",
      ["f".repeat(40), "owner/name", "src/local.ts", 1, "low", "local-comment", now],
    );
    const localBefore = raw
      .query("SELECT fingerprint, comment_id FROM findings WHERE repo = ? AND pr = 0")
      .all("owner/name");
    const owner = db.upsertScanFinding(finding());
    const other = db.upsertScanFinding(
      finding({ repo: "other/name", current_path: "src/other.ts", current_line: 7, current_end_line: 7 }),
    );
    const updatedOther = db.upsertScanFinding(
      finding({
        repo: "other/name",
        run_id: "scan-other",
        head_sha: "d".repeat(40),
        current_path: "src/updated.ts",
        current_line: 8,
        current_end_line: 8,
      }),
    );
    expect(owner.id).not.toBe(other.id);
    expect(updatedOther).toMatchObject({
      id: other.id,
      current_path: "src/updated.ts",
      last_run_id: "scan-other",
    });
    expect(db.listScanFindings("owner/name")[0]?.current_path).toBe("src/current.ts");
    expect(
      raw.query("SELECT fingerprint, comment_id FROM findings WHERE repo = ? AND pr = 0").all("owner/name"),
    ).toEqual(localBefore);
  } finally {
    db.close();
  }
});

test("scan state rejects invalid finding boundaries and issue URLs", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.upsertScanFinding(finding());
    for (const overrides of [
      { original_path: "../unsafe.ts" },
      { current_path: "/unsafe.ts" },
      { fingerprint: "bad" },
      { head_sha: "a".repeat(39) },
      { original_blob: "a".repeat(41) },
      { current_blob: "a".repeat(63) },
      { head_sha: "a".repeat(65) },
      { original_blob: "g".repeat(40) },
      { current_blob: "a".repeat(39) + String.fromCharCode(10) },
      { original_end_line: 2 },
      { owner: null, owner_source: "codeowners" as const },
      { owner: "@owner", owner_source: "none" as const },
      { confidence: 1.1 },
      { source: "invalid" as never },
    ])
      expect(() => db.upsertScanFinding(finding(overrides))).toThrow();
    expect(
      db.updateScanFindingIssue(
        "owner/name",
        fingerprint,
        { number: 1, url: "http://example.test/issues/1", state: "open" },
        now,
      ),
    ).toBe(true);
    for (const url of [
      "relative/path",
      "ftp://example.test/issue",
      "https://user:pass@example.test/issue",
      "https://",
      "https://example.test/\nissue",
    ])
      expect(() =>
        db.updateScanFindingIssue("owner/name", fingerprint, { number: 1, url, state: "open" }, now),
      ).toThrow("invalid issue URL");
    expect(
      db.updateScanFindingIssue("owner/name", fingerprint, { number: null, url: null, state: null }, now),
    ).toBe(true);
  } finally {
    db.close();
  }
});

test("scan state persists canonical SHA-256 heads and blobs", async () => {
  const db = await StateDb.open(":memory:");
  const sha256 = "A".repeat(64);
  const canonical = sha256.toLowerCase();
  try {
    db.upsertScanFinding(finding({ head_sha: sha256, original_blob: sha256, current_blob: sha256 }));
    expect(db.listOpenScanFindings("owner/name")[0]).toMatchObject({
      first_seen_head: canonical,
      last_seen_head: canonical,
      original_blob: canonical,
      current_blob: canonical,
    });
    expect(db.markScanFindingFixed("owner/name", fingerprint, "scan-2", sha256, now)).toEqual({
      exists: true,
      changed: true,
    });
    expect(db.listScanFindings("owner/name", "fixed")[0]).toMatchObject({
      last_seen_head: canonical,
      status: "fixed",
    });
  } finally {
    db.close();
  }
});

test("scan write plans roll back fixed and upsert mutations together", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.upsertScanFinding(finding());
    db.acquireScanLease("owner/name", "owner", head, now, 24 * 60 * 60 * 1000);
    const before = db.listScanFindings("owner/name");
    expect(() =>
      db.applyScanWritePlan({
        repo: "owner/name",
        run_id: "scan-2",
        head_sha: "d".repeat(40),
        now,
        owner: "owner",
        fixed: [fingerprint],
        upserts: [
          finding({ fingerprint: "e".repeat(40) }),
          finding({ fingerprint: "f".repeat(40), body: "bad\0body" }),
        ],
      }),
    ).toThrow("invalid finding body");
    expect(db.listScanFindings("owner/name")).toEqual(before);
  } finally {
    db.close();
  }
});

test("scan write plans require their current lease owner", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.upsertScanFinding(finding());
    const before = db.listScanFindings("owner/name");
    const plan = {
      repo: "owner/name",
      run_id: "scan-2",
      head_sha: "d".repeat(40),
      now,
      owner: "owner",
      fixed: [fingerprint],
      upserts: [],
    };
    expect(() => db.applyScanWritePlan({ ...plan, fixed: [], upserts: [] })).toThrow(
      "scan lease lost; scan state not persisted",
    );
    expect(() => db.applyScanWritePlan(plan)).toThrow("scan lease lost; scan state not persisted");
    expect(db.listScanFindings("owner/name")).toEqual(before);
    db.acquireScanLease("owner/name", "other", head, now, 24 * 60 * 60 * 1000);
    expect(() => db.applyScanWritePlan(plan)).toThrow("scan lease lost; scan state not persisted");
    expect(db.listScanFindings("owner/name")).toEqual(before);
    db.releaseScanLease("owner/name", "other");
    db.acquireScanLease("owner/name", "owner", head, now, 24 * 60 * 60 * 1000);
    expect(db.applyScanWritePlan(plan)).toEqual({ fixed: 1, upserted: 0 });
    expect(db.listScanFindings("owner/name", "fixed")).toHaveLength(1);
  } finally {
    db.close();
  }
});
