import { expect, test } from "bun:test";
import {
  SCAN_ISSUE_BODY_LIMIT,
  canonicalScanIssueRepo,
  reconcileScanIssues,
  scanIssueManagedBody,
  scanIssueMarker,
} from "../src/scan/issues.ts";
import { type ScanFindingRow, findingFingerprint } from "../src/state/db.ts";
import type { VcsIssue } from "../src/vcs/provider.ts";

const fingerprint = findingFingerprint({
  repo: "owner/name",
  file: "src/a.ts",
  kind: "bug",
  lineText: "const a = 1;",
});
const now = "2026-01-02T03:04:05.000Z";

function row(overrides: Partial<ScanFindingRow> = {}): ScanFindingRow {
  return {
    id: "id",
    repo: "owner/name",
    fingerprint,
    first_run_id: "run",
    last_run_id: "run",
    first_seen_head: "c".repeat(40),
    last_seen_head: "c".repeat(40),
    original_path: "src/a.ts",
    original_blob: "d".repeat(40),
    original_line: 1,
    original_end_line: 1,
    current_path: "src/a.ts",
    current_blob: "d".repeat(40),
    current_line: 2,
    current_end_line: 2,
    rule_id: "scan:rule",
    source: "correctness",
    kind: "bug",
    severity: "high",
    title: "Title",
    body: "Body",
    suggestion: null,
    confidence: 1,
    verdict: "real",
    owner: "@owner",
    owner_source: "codeowners",
    status: "open",
    created_at: now,
    updated_at: now,
    fixed_at: null,
    issue_number: null,
    issue_url: null,
    issue_state: null,
    ...overrides,
  };
}

function issue(number: number, body = "", overrides: Partial<VcsIssue> = {}): VcsIssue {
  return {
    number,
    title: "Title",
    body,
    state: "open",
    html_url: `https://example.test/${number}`,
    updated_at: now,
    ...overrides,
  };
}

function first<T>(items: readonly T[]): T {
  const value = items.at(0);
  if (!value) {
    throw new Error("expected item");
  }
  return value;
}

function fake(issues: VcsIssue[] = []) {
  const calls: string[] = [];
  const persisted: unknown[] = [];
  return {
    calls,
    persisted,
    vcs: {
      async listIssues() {
        calls.push("list");
        return issues;
      },
      async createIssue(_repo: string, input: { title: string; body?: string }) {
        calls.push("create");
        const next = issue(99, input.body, { title: input.title });
        issues.push(next);
        return next;
      },
      async updateIssue(_repo: string, number: number, patch: object) {
        calls.push(`update:${number}`);
        const value = issues.find((entry) => entry.number === number);
        if (!value) {
          throw new Error("expected issue");
        }
        Object.assign(value, patch);
        return value;
      },
    },
    state: {
      updateScanFindingIssue(...args: unknown[]) {
        calls.push("persist");
        persisted.push(args);
        return true;
      },
    },
  };
}

async function run(
  active: ScanFindingRow[],
  fixed: ScanFindingRow[],
  harness = fake(),
  complete = true,
  guard = () => true,
) {
  return {
    result: await reconcileScanIssues({
      repo: "OWNER/Name",
      complete,
      active,
      fixed,
      vcs: harness.vcs,
      state: harness.state,
      now,
      guard,
    }),
    harness,
  };
}

test("canonicalizes 40- and 64-hex markers and rejects invalid fingerprints", () => {
  const legacyFingerprint = "A".repeat(64);
  expect(canonicalScanIssueRepo("OWNER/Name")).toBe("owner/name");
  expect(fingerprint).toHaveLength(40);
  expect(scanIssueMarker("OWNER/Name", fingerprint.toUpperCase())).toBe(
    `<!-- revu:scan:owner/name:${fingerprint} -->`,
  );
  expect(scanIssueMarker("OWNER/Name", legacyFingerprint)).toBe(
    `<!-- revu:scan:owner/name:${legacyFingerprint.toLowerCase()} -->`,
  );
  expect(() => canonicalScanIssueRepo("owner/name/x")).toThrow();
  expect(() => scanIssueMarker("owner/name", "a".repeat(41))).toThrow();
});

test("creates once then persists after GitHub success", async () => {
  const harness = fake();
  const { result } = await run([row()], [], harness);
  expect(result.created).toEqual([99]);
  expect(harness.calls).toEqual(["list", "create", "persist"]);
  expect(harness.vcs).toBeDefined();
  expect(harness.persisted).toHaveLength(1);
});

test("bounds create and update titles by UTF-8 bytes", async () => {
  const created: VcsIssue[] = [];
  await run([row({ title: "🙂".repeat(100) })], [], fake(created));
  expect(Buffer.byteLength(first(created).title)).toBeLessThanOrEqual(240);
  expect(first(created).title).not.toContain("�");

  const marker = scanIssueMarker("owner/name", fingerprint);
  const existing = issue(2, `${marker}\n\n${scanIssueManagedBody(row())}`, { title: "old" });
  await run([row({ title: "é*".repeat(200) })], [], fake([existing]));
  expect(Buffer.byteLength(existing.title)).toBeLessThanOrEqual(240);
  expect(existing.title).toContain("\\*");
  expect(existing.title).not.toContain("�");

  const ascii: VcsIssue[] = [];
  await run([row({ title: "ordinary ASCII title" })], [], fake(ascii));
  expect(first(ascii).title).toBe("ordinary ASCII title");
});

test("persisted issue number fast path and fallback marker lookup update in place", async () => {
  const marker = scanIssueMarker("owner/name", fingerprint);
  const firstIssue = issue(8, `${marker}\n\n<!-- revu:managed:start -->old<!-- revu:managed:end -->`);
  const secondIssue = issue(3, `${marker}\n\n<!-- revu:managed:start -->old<!-- revu:managed:end -->`);
  const harness = fake([firstIssue, secondIssue]);
  const { result } = await run([row({ issue_number: 8, body: "new" })], [], harness);
  expect(result.updated).toEqual([8]);
  expect(result.skipped).toContainEqual({
    fingerprint,
    reason: "duplicate marker issue",
  });
  const fallback = fake([issue(4, `${marker}\n\n<!-- revu:managed:start -->old<!-- revu:managed:end -->`)]);
  expect((await run([row({ body: "new" })], [], fallback)).result.updated).toEqual([4]);
});

test("uses lowest open marker issue when persisted link is closed", async () => {
  const marker = scanIssueMarker("owner/name", fingerprint);
  const closed = issue(7, marker, { state: "closed" });
  const higherOpen = issue(9, `${marker}\n\n<!-- revu:managed:start -->old<!-- revu:managed:end -->`);
  const lowerOpen = issue(3, `${marker}\n\n<!-- revu:managed:start -->old<!-- revu:managed:end -->`);
  const harness = fake([closed, higherOpen, lowerOpen]);

  const { result } = await run([row({ issue_number: 7, body: "new" })], [], harness);

  expect(result.created).toEqual([]);
  expect(result.updated).toEqual([3]);
  expect(result.skipped).toContainEqual({ fingerprint, reason: "duplicate marker issue" });
  expect(closed).toMatchObject({ body: marker, state: "closed" });
  expect(harness.calls).toEqual(["list", "update:3", "persist"]);
  expect(harness.persisted).toContainEqual([
    "owner/name",
    fingerprint,
    { number: 3, url: "https://example.test/3", state: "open" },
    now,
  ]);
});

test("managed replacement preserves human text; marker-only and malformed sections skip", async () => {
  const marker = scanIssueMarker("owner/name", fingerprint);
  const existing = issue(
    2,
    `prefix\n${marker}\n<!-- revu:managed:start -->old<!-- revu:managed:end -->\nsuffix`,
  );
  const harness = fake([existing]);
  await run([row({ body: "new" })], [], harness);
  expect(existing.body).toContain("prefix");
  expect(existing.body).toContain("suffix");
  expect(existing.body).toContain("new");
  const markerOnly = issue(3, `${marker}\nhuman`);
  const skipped = fake([markerOnly]);
  expect((await run([row({ body: "new" })], [], skipped)).result.skipped).toContainEqual({
    fingerprint,
    reason: "malformed managed section",
  });
  expect(skipped.calls).toEqual(["list"]);
  const malformed = fake([
    issue(4, `${marker}\n<!-- revu:managed:start --><!-- revu:managed:start --><!-- revu:managed:end -->`),
  ]);
  expect(first((await run([row()], [], malformed)).result.skipped).reason).toBe("malformed managed section");
  expect(malformed.calls).toEqual(["list"]);
});

test("fixed closed issue creates and links a new issue when finding reappears", async () => {
  const marker = scanIssueMarker("owner/name", fingerprint);
  const oldIssue = issue(7, marker);
  const harness = fake([oldIssue]);
  expect((await run([], [row({ status: "fixed", issue_number: 7 })], harness)).result.closed).toEqual([7]);
  const oldIssueSnapshot = { body: oldIssue.body, title: oldIssue.title };

  const { result } = await run(
    [row({ issue_number: 7, issue_url: "https://example.test/7", issue_state: "closed" })],
    [],
    harness,
  );

  expect(result.created).toEqual([99]);
  expect(oldIssue).toMatchObject({ ...oldIssueSnapshot, state: "closed" });
  expect(harness.calls).toEqual(["list", "update:7", "persist", "list", "create", "persist"]);
  expect(harness.persisted).toContainEqual([
    "owner/name",
    fingerprint,
    { number: 99, url: "https://example.test/99", state: "open" },
    now,
  ]);
});

test("fixed closes exact open marker only on complete scans", async () => {
  const marker = scanIssueMarker("owner/name", fingerprint);
  const harness = fake([issue(7, marker)]);
  expect((await run([], [row({ status: "fixed" })], harness)).result.closed).toEqual([7]);
  expect(harness.calls).toEqual(["list", "update:7", "persist"]);
  const incomplete = fake([issue(7, marker)]);
  expect((await run([], [row({ status: "fixed" })], incomplete, false)).result.closed).toEqual([]);
  expect(incomplete.calls).toEqual(["list"]);
});

test("receiver-sensitive VCS methods retain their receiver", async () => {
  const calls: string[] = [];
  const issues: VcsIssue[] = [];
  const vcs = {
    calls,
    issues,
    async listIssues() {
      this.calls.push("list");
      return { issues: this.issues, complete: true };
    },
    async createIssue(_repo: string, input: { title: string; body?: string }) {
      this.calls.push("create");
      const created = issue(1, input.body, { title: input.title });
      this.issues.push(created);
      return created;
    },
    async updateIssue(_repo: string, number: number, patch: object) {
      this.calls.push(`update:${number}`);
      const found = this.issues.find((value) => value.number === number);
      if (!found) throw new Error("missing issue");
      Object.assign(found, patch);
      return found;
    },
  };
  const state = { updateScanFindingIssue: () => true };
  expect(
    (
      await reconcileScanIssues({
        repo: "owner/name",
        complete: true,
        active: [row()],
        fixed: [],
        vcs,
        state,
        now,
        guard: () => true,
      })
    ).created,
  ).toEqual([1]);
  expect(
    (
      await reconcileScanIssues({
        repo: "owner/name",
        complete: true,
        active: [row({ body: "new" })],
        fixed: [],
        vcs,
        state,
        now,
        guard: () => true,
      })
    ).updated,
  ).toEqual([1]);
  expect(
    (
      await reconcileScanIssues({
        repo: "owner/name",
        complete: true,
        active: [],
        fixed: [row({ status: "fixed" })],
        vcs,
        state,
        now,
        guard: () => true,
      })
    ).closed,
  ).toEqual([1]);
  expect(calls).toEqual(["list", "create", "list", "update:1", "list", "update:1"]);
});

test("incomplete issue listings make no mutations", async () => {
  const calls: string[] = [];
  const vcs = {
    calls,
    async listIssues() {
      this.calls.push("list");
      return { issues: [issue(1)], complete: false };
    },
    async createIssue() {
      this.calls.push("create");
      return issue(2);
    },
    async updateIssue() {
      this.calls.push("update");
      return issue(1);
    },
  };
  const result = await reconcileScanIssues({
    repo: "owner/name",
    complete: true,
    active: [row()],
    fixed: [],
    vcs,
    state: { updateScanFindingIssue: () => true },
    now,
    guard: () => true,
  });
  expect(result).toMatchObject({ status: "skipped", diagnostics: ["issue listing incomplete"] });
  expect(calls).toEqual(["list"]);
});

test("lease loss stops remaining issue mutations and persistence", async () => {
  const harness = fake();
  const checks = [true, true, false];
  const { result } = await run(
    [row(), row({ fingerprint: "b".repeat(40) })],
    [row({ fingerprint: "c".repeat(40), status: "fixed" })],
    harness,
    true,
    () => checks.shift() ?? false,
  );
  expect(harness.calls).toEqual(["list", "create", "persist"]);
  expect(harness.persisted).toHaveLength(1);
  expect(result.status).toBe("skipped");
  expect(result.diagnostics).toContain("scan lease lost; remaining issue mutations skipped");
});

test("retains managed issues beyond ordinary reconciliation caps", async () => {
  const marker = scanIssueMarker("owner/name", fingerprint);
  const issues = Array.from({ length: 501 }, (_, index) => issue(index + 1));
  issues.push(issue(999, `${marker}\n<!-- revu:managed:start -->old<!-- revu:managed:end -->`));
  const harness = fake(issues);
  expect((await run([row({ body: "new" })], [], harness)).result.updated).toEqual([999]);
});

test("retains marker-only issues beyond ordinary caps and skips mutation", async () => {
  const marker = scanIssueMarker("owner/name", fingerprint);
  const issues = Array.from({ length: 501 }, (_, index) => issue(index + 1));
  issues.push(issue(999, marker));
  const harness = fake(issues);
  const { result } = await run([row({ body: "new" })], [], harness);
  expect(result.created).toEqual([]);
  expect(result.updated).toEqual([]);
  expect(result.skipped).toContainEqual({ fingerprint, reason: "malformed managed section" });
  expect(harness.calls).toEqual(["list"]);
});

test("truncated managed bodies retain markers and remain replaceable", async () => {
  const marker = scanIssueMarker("owner/name", fingerprint);
  const existing = issue(1, `${marker}\n\n${scanIssueManagedBody(row())}`);
  const harness = fake([existing]);
  await run([row({ body: "x".repeat(SCAN_ISSUE_BODY_LIMIT) })], [], harness);
  expect(Buffer.byteLength(existing.body)).toBeLessThanOrEqual(SCAN_ISSUE_BODY_LIMIT);
  expect(existing.body.split("<!-- revu:managed:start -->")).toHaveLength(2);
  expect(existing.body.split("<!-- revu:managed:end -->")).toHaveLength(2);
  expect(existing.body).toContain("[revu: body truncated]");
  expect((await run([row({ body: "again" })], [], harness)).result.updated).toEqual([1]);
});

test("capability/list/create/update failures are nonfatal without writes", async () => {
  const missing = await reconcileScanIssues({
    repo: "owner/name",
    complete: true,
    active: [row()],
    fixed: [],
    vcs: {},
    state: { updateScanFindingIssue: () => true },
    now,
    guard: () => true,
  });
  expect(missing.status).toBe("skipped");
  const list = fake();
  list.vcs.listIssues = async () => {
    throw new Error("down");
  };
  expect(first((await run([row()], [], list)).result.errors).operation).toBe("list");
  const create = fake();
  create.vcs.createIssue = async () => {
    throw new Error("down");
  };
  expect(first((await run([row()], [], create)).result.errors).operation).toBe("create");
  const marker = scanIssueMarker("owner/name", fingerprint);
  const update = fake([
    issue(
      1,
      `${marker}
<!-- revu:managed:start -->old<!-- revu:managed:end -->`,
    ),
  ]);
  update.vcs.updateIssue = async () => {
    throw new Error("down");
  };
  expect(first((await run([row({ body: "new" })], [], update)).result.errors).operation).toBe("update");
});

test("state failure after mutation reports pending error without retry", async () => {
  const harness = fake();
  harness.state.updateScanFindingIssue = () => {
    throw new Error("state down");
  };
  const { result } = await run([row()], [], harness);
  expect(result.created).toEqual([99]);
  expect(result.errors).toContainEqual({
    fingerprint,
    operation: "persist",
    message: "state down",
  });
  expect(harness.calls).toEqual(["list", "create"]);
});

test("rejects duplicate and overlapping fingerprints before mutation", async () => {
  const harness = fake();
  expect((await run([row(), row()], [], harness)).result.status).toBe("invalid");
  expect(harness.calls).toEqual([]);
  const overlap = fake();
  expect((await run([row()], [row({ status: "fixed" })], overlap)).result.status).toBe("invalid");
  expect(overlap.calls).toEqual([]);
});

test("sorts deterministically, bounds inputs, and escapes untrusted markdown", async () => {
  const rows = Array.from({ length: 102 }, (_, index) =>
    row({
      fingerprint: index.toString(16).padStart(64, "0"),
      status: "fixed",
      title: "<script> *x*",
    }),
  );
  const harness = fake();
  const { result } = await run([], rows.reverse(), harness, false);
  expect(result.created).toEqual([]);
  expect(result.diagnostics).toContain("findings capped");
  expect(first(result.skipped).fingerprint).toBe("0".repeat(64));
  const body = scanIssueManagedBody(
    row({
      body: `<b>\n${"x".repeat(SCAN_ISSUE_BODY_LIMIT)}`,
      title: "<script>",
    }),
  );
  expect(body).not.toContain("<script>");
  expect(body).not.toContain("<b>");
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(SCAN_ISSUE_BODY_LIMIT);
  expect(body.split("<!-- revu:managed:start -->")).toHaveLength(2);
  expect(body.split("<!-- revu:managed:end -->")).toHaveLength(2);
  expect(body).toContain("[revu: body truncated]");
  const multibyte = scanIssueManagedBody(row({ body: "🙂".repeat(SCAN_ISSUE_BODY_LIMIT) }));
  expect(Buffer.byteLength(multibyte)).toBeLessThanOrEqual(SCAN_ISSUE_BODY_LIMIT);
  expect(multibyte).not.toContain("�");
  expect(multibyte).toContain("[revu: body truncated]");
});

test("managed replacement shares byte budget across human text", async () => {
  const marker = scanIssueMarker("owner/name", fingerprint);
  for (const [prefix, suffix] of [
    ["p".repeat(SCAN_ISSUE_BODY_LIMIT), "suffix"],
    ["prefix", "s".repeat(SCAN_ISSUE_BODY_LIMIT)],
    ["p".repeat(SCAN_ISSUE_BODY_LIMIT), "s".repeat(SCAN_ISSUE_BODY_LIMIT)],
    ["🙂".repeat(SCAN_ISSUE_BODY_LIMIT), "é".repeat(SCAN_ISSUE_BODY_LIMIT)],
  ]) {
    const existing = issue(1, `${prefix}\n${marker}\n${scanIssueManagedBody(row())}\n${suffix}`);
    const harness = fake([existing]);
    await run([row({ body: "new" })], [], harness);
    expect(Buffer.byteLength(existing.body)).toBeLessThanOrEqual(SCAN_ISSUE_BODY_LIMIT);
    expect(existing.body.split("<!-- revu:managed:start -->")).toHaveLength(2);
    expect(existing.body.split("<!-- revu:managed:end -->")).toHaveLength(2);
    expect(existing.body).toContain("[revu: body truncated]");
    expect((await run([row({ body: "again" })], [], harness)).result.updated).toEqual([1]);
  }
  const exact = issue(2, `${"p".repeat(SCAN_ISSUE_BODY_LIMIT)}\n${marker}\n${scanIssueManagedBody(row())}`);
  await run([row({ body: "new" })], [], fake([exact]));
  expect(Buffer.byteLength(exact.body)).toBe(SCAN_ISSUE_BODY_LIMIT);
});

test("current issue persists missing or stale state without VCS updates", async () => {
  const marker = scanIssueMarker("owner/name", fingerprint);
  const current = issue(2, `${marker}\n\n${scanIssueManagedBody(row())}`);
  for (const finding of [
    row(),
    row({ issue_number: 2, issue_url: current.html_url, issue_state: "closed" }),
  ]) {
    const harness = fake([current]);
    expect((await run([finding], [], harness)).result.updated).toEqual([]);
    expect(harness.calls).toEqual(["list", "persist"]);
    expect(harness.persisted).toContainEqual([
      "owner/name",
      fingerprint,
      { number: 2, url: current.html_url, state: "open" },
      now,
    ]);
  }
  const correct = fake([current]);
  await run([row({ issue_number: 2, issue_url: current.html_url, issue_state: "open" })], [], correct);
  expect(correct.calls).toEqual(["list"]);
  const retry = fake([current]);
  let attempts = 0;
  retry.state.updateScanFindingIssue = () => {
    retry.calls.push("persist");
    return ++attempts > 1;
  };
  expect(first((await run([row()], [], retry)).result.errors).operation).toBe("persist");
  expect((await run([row()], [], retry)).result.errors).toEqual([]);
  expect(retry.calls).toEqual(["list", "persist", "list", "persist"]);
});
