import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanIssueManagedBody, scanIssueMarker } from "../src/scan/issues.ts";
import { persistScanFindings } from "../src/scan/persist.ts";
import type { ScanFindingInput, ScanFindingRow } from "../src/state/db.ts";
import type { Finding } from "../src/types.ts";

const now = "2026-09-21T12:00:00.000Z";
const fingerprint = "a".repeat(64);

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "finding",
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "src/a.ts",
    line: 1,
    end_line: 1,
    rule_id: "scan:rule",
    title: "Title",
    body: "Body",
    confidence: 1,
    fingerprint,
    verdict: "real",
    ...overrides,
  };
}

function row(overrides: Partial<ScanFindingRow> = {}): ScanFindingRow {
  return {
    id: "row",
    repo: "/durable/repo",
    fingerprint,
    first_run_id: "old",
    last_run_id: "old",
    first_seen_head: "b".repeat(40),
    last_seen_head: "b".repeat(40),
    original_path: "src/a.ts",
    original_blob: "c".repeat(40),
    original_line: 1,
    original_end_line: 1,
    current_path: "src/a.ts",
    current_blob: "c".repeat(40),
    current_line: 1,
    current_end_line: 1,
    rule_id: "scan:rule",
    source: "correctness",
    kind: "bug",
    severity: "high",
    title: "Title",
    body: "Body",
    suggestion: null,
    confidence: 1,
    verdict: "real",
    owner: null,
    owner_source: "none",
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

function state(open: ScanFindingRow[] = []) {
  const inputs: ScanFindingInput[] = [];
  const fixed: string[] = [];
  const issueUpdates: unknown[][] = [];
  return {
    inputs,
    fixed,
    issueUpdates,
    listOpenScanFindings: (repo: string) =>
      open.filter((value) => value.repo === repo && value.status === "open"),
    listScanFindings: (repo: string, status?: "open" | "fixed") =>
      open.filter((value) => value.repo === repo && (status === undefined || value.status === status)),
    listFixedScanFindingsWithOpenIssues: (repo: string, limit: number) =>
      open
        .filter(
          (value) =>
            value.repo === repo &&
            value.status === "fixed" &&
            value.issue_number !== null &&
            value.issue_state === "open",
        )
        .sort((left, right) => left.fingerprint.localeCompare(right.fingerprint))
        .slice(0, limit),
    renewScanLease: () => true,
    upsertScanFinding(input: ScanFindingInput) {
      inputs.push(input);
      const existing = open.find(
        (value) => value.repo === input.repo && value.fingerprint === input.fingerprint,
      );
      const next = row({
        ...input,
        id: existing?.id ?? input.fingerprint,
        status: "open",
        created_at: existing?.created_at ?? now,
        updated_at: input.now ?? now,
      });
      if (existing) {
        Object.assign(existing, next, {
          original_path: existing.original_path,
          original_blob: existing.original_blob,
          original_line: existing.original_line,
        });
      } else {
        open.push(next);
      }
      return next;
    },
    markScanFindingFixed(repo: string, value: string) {
      fixed.push(value);
      const existing = open.find((entry) => entry.repo === repo && entry.fingerprint === value);
      if (existing) existing.status = "fixed";
      return { exists: !!existing, changed: !!existing };
    },
    applyScanWritePlan(plan: {
      repo: string;
      fixed: readonly string[];
      upserts: readonly ScanFindingInput[];
    }) {
      for (const fingerprint of plan.fixed) this.markScanFindingFixed(plan.repo, fingerprint);
      for (const input of plan.upserts) this.upsertScanFinding({ ...input, repo: plan.repo });
      return { fixed: plan.fixed.length, upserted: plan.upserts.length };
    },
    updateScanFindingIssue(...args: unknown[]) {
      issueUpdates.push(args);
      const [repo, fingerprint, issue] = args as [
        string,
        string,
        { number: number | null; url: string | null; state: string | null },
      ];
      const existing = open.find((value) => value.repo === repo && value.fingerprint === fingerprint);
      if (existing)
        Object.assign(existing, {
          issue_number: issue.number,
          issue_url: issue.url,
          issue_state: issue.state,
        });
      return true;
    },
  };
}

async function git(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(err);
  return out.trim();
}

async function repo(files: Record<string, string>) {
  const cwd = await mkdtemp(join(tmpdir(), "revu-scan-persist-"));
  await git(cwd, ["init", "-q"]);
  await git(cwd, ["config", "user.email", "test@example.com"]);
  await git(cwd, ["config", "user.name", "Test"]);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(cwd, path, ".."), { recursive: true });
    await Bun.write(join(cwd, path), text);
  }
  await git(cwd, ["add", "."]);
  await git(cwd, ["commit", "-qm", "initial"]);
  return {
    cwd,
    head: await git(cwd, ["rev-parse", "HEAD"]),
    cleanup: () => rm(cwd, { recursive: true, force: true }),
  };
}

test("scopes fake persistence rows by repository and fingerprint", () => {
  const local = row({ repo: "/repo/local" });
  const other = row({ repo: "/repo/other" });
  const db = state([local, other]);

  db.upsertScanFinding({ ...local, run_id: "run", head_sha: "b".repeat(40), title: "Updated", now });
  expect(db.listOpenScanFindings(local.repo)).toMatchObject([{ repo: local.repo, title: "Updated" }]);
  expect(db.listScanFindings(other.repo)).toEqual([other]);

  db.markScanFindingFixed(local.repo, fingerprint);
  expect(db.listScanFindings(local.repo, "fixed")).toMatchObject([{ repo: local.repo }]);
  expect(db.listOpenScanFindings(other.repo)).toEqual([other]);
});
test("persists exact-head blobs despite dirty checkout and preserves original identity", async () => {
  const fixture = await repo({ CODEOWNERS: "* @owner\n", "src/a.ts": "head\n" });
  try {
    await writeFile(join(fixture.cwd, "src/a.ts"), "dirty\n");
    await writeFile(join(fixture.cwd, "CODEOWNERS"), "* @dirty\n");
    const db = state();
    const input = {
      repo: fixture.cwd,
      head: fixture.head,
      files: ["src/a.ts"],
      exclusions: [],
      findings: [finding()],
      complete: true,
      state: db,
      now,
      owner: "owner",
      leaseNow: () => now,
    };
    const first = await persistScanFindings({ ...input, runId: "one" }, { fallbackOwner: "@fallback" });
    const expected = await git(fixture.cwd, ["rev-parse", `${fixture.head}:src/a.ts`]);
    expect(first.persisted).toBe(1);
    expect(db.inputs[0]).toMatchObject({
      repo: fixture.cwd,
      original_blob: expected,
      current_blob: expected,
      owner: "@owner",
      owner_source: "codeowners",
    });
    await persistScanFindings({ ...input, runId: "two", findings: [finding({ title: "Updated" })] });
    expect(db.listOpenScanFindings(fixture.cwd)[0]).toMatchObject({
      original_blob: expected,
      original_path: "src/a.ts",
      title: "Updated",
    });
  } finally {
    await fixture.cleanup();
  }
});

test("does not fall through an unavailable higher-priority CODEOWNERS candidate", async () => {
  const fixture = await repo({
    ".github/CODEOWNERS": "\0",
    CODEOWNERS: "* @root\n",
    "src/a.ts": "head\n",
  });
  try {
    const db = state();
    const result = await persistScanFindings({
      runId: "run",
      repo: fixture.cwd,
      head: fixture.head,
      files: ["src/a.ts"],
      exclusions: [],
      findings: [finding()],
      complete: true,
      state: db,
      now,
      owner: "owner",
      leaseNow: () => now,
    });
    expect(db.inputs[0]).toMatchObject({ owner: "test@example.com", owner_source: "blame" });
    expect(result.ownership.diagnostics).toContain(".github/CODEOWNERS: unavailable");
  } finally {
    await fixture.cleanup();
  }
});

test("uses exact-head CODEOWNERS between source and CODEOWNERS limits", async () => {
  const fixture = await repo({
    ".github/CODEOWNERS": `* @large\n${"#".repeat(2 * 1024 * 1024 + 1)}`,
    "src/a.ts": "head\n",
  });
  try {
    const db = state();
    await persistScanFindings({
      runId: "run",
      repo: fixture.cwd,
      head: fixture.head,
      files: ["src/a.ts"],
      exclusions: [],
      findings: [finding()],
      complete: true,
      state: db,
      now,
      owner: "owner",
      leaseNow: () => now,
    });
    expect(db.inputs[0]).toMatchObject({ owner: "@large", owner_source: "codeowners" });
  } finally {
    await fixture.cleanup();
  }
});

test("rejects an exactly 3 MiB CODEOWNERS candidate without falling through", async () => {
  const fixture = await repo({
    ".github/CODEOWNERS": "#".repeat(3 * 1024 * 1024),
    CODEOWNERS: "* @root\n",
    "src/a.ts": "head\n",
  });
  try {
    const db = state();
    const result = await persistScanFindings({
      runId: "run",
      repo: fixture.cwd,
      head: fixture.head,
      files: ["src/a.ts"],
      exclusions: [],
      findings: [finding()],
      complete: true,
      state: db,
      now,
      owner: "owner",
      leaseNow: () => now,
    });
    expect(db.inputs[0]).toMatchObject({ owner: "test@example.com", owner_source: "blame" });
    expect(result.ownership.diagnostics).toContain(".github/CODEOWNERS: exceeds 3145728 byte limit");
  } finally {
    await fixture.cleanup();
  }
});

test("partial, out-of-scope, excluded, and missing paths never resolve incorrectly", async () => {
  const fixture = await repo({ "src/a.ts": "one\n", "src/b.ts": "two\n" });
  try {
    const blob = await git(fixture.cwd, ["rev-parse", `${fixture.head}:src/a.ts`]);
    const db = state([row({ repo: fixture.cwd, current_blob: blob, original_blob: blob })]);
    const base = {
      runId: "run",
      repo: fixture.cwd,
      head: fixture.head,
      findings: [],
      state: db,
      now,
      owner: "owner",
      leaseNow: () => now,
    };
    expect(
      (await persistScanFindings({ ...base, files: ["src/a.ts"], exclusions: [], complete: false }))
        .resolution.fixed,
    ).toBe(0);
    await persistScanFindings({ ...base, files: ["src/b.ts"], exclusions: [], complete: true });
    await persistScanFindings({
      ...base,
      files: ["src/a.ts"],
      exclusions: [{ file: "src/a.ts" }],
      complete: true,
    });
    expect(db.fixed).toEqual([]);
    await expect(
      persistScanFindings({
        ...base,
        files: ["missing.ts"],
        exclusions: [],
        findings: [finding({ file: "missing.ts" })],
        complete: true,
      }),
    ).rejects.toThrow("missing reviewed scan path");
  } finally {
    await fixture.cleanup();
  }
});

test("drops out-of-reviewed findings without reconciling unrelated scan issues", async () => {
  const fixture = await repo({ "src/a.ts": "one\n", "src/b.ts": "two\n" });
  try {
    const bBlob = await git(fixture.cwd, ["rev-parse", `${fixture.head}:src/b.ts`]);
    const db = state([
      row({
        repo: fixture.cwd,
        status: "fixed",
        current_path: "src/b.ts",
        current_blob: bBlob,
        original_blob: bBlob,
      }),
      row({
        repo: fixture.cwd,
        fingerprint: "b".repeat(64),
        current_path: "src/b.ts",
        current_blob: bBlob,
        original_blob: bBlob,
      }),
    ]);
    const mutations: string[] = [];
    const result = await persistScanFindings(
      {
        runId: "run",
        repo: fixture.cwd,
        head: fixture.head,
        files: ["src/a.ts"],
        exclusions: [],
        findings: [finding({ file: "src/b.ts" })],
        complete: true,
        state: db,
        now,
        owner: "owner",
        leaseNow: () => now,
      },
      {
        githubRepo: "owner/repo",
        issues: true,
        vcs: {
          async listIssues() {
            return { issues: [], complete: true };
          },
          async createIssue() {
            mutations.push("create");
            throw new Error("unexpected");
          },
          async updateIssue() {
            mutations.push("update");
            throw new Error("unexpected");
          },
        },
      },
    );
    expect(result.persisted).toBe(0);
    expect(result.diagnostics).toContain("scan findings outside reviewed scope: 1");
    expect(db.inputs).toEqual([]);
    expect(db.listScanFindings(fixture.cwd, "fixed")).toHaveLength(1);
    expect(mutations).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

test("complete snapshots resolve deleted findings without weakening partial, exclusion, or unavailable guards", async () => {
  const fixture = await repo({ "src/a.ts": "one\n" });
  try {
    const blob = await git(fixture.cwd, ["rev-parse", `${fixture.head}:src/a.ts`]);
    await rm(join(fixture.cwd, "src/a.ts"));
    await git(fixture.cwd, ["add", "-A"]);
    await git(fixture.cwd, ["commit", "-qm", "delete"]);
    const head = await git(fixture.cwd, ["rev-parse", "HEAD"]);
    const input = {
      runId: "run",
      repo: fixture.cwd,
      head,
      files: [],
      findings: [],
      now,
      owner: "owner",
      leaseNow: () => now,
    };

    const complete = state([
      row({ repo: fixture.cwd, last_seen_head: fixture.head, current_blob: blob, original_blob: blob }),
    ]);
    const resolved = await persistScanFindings({ ...input, exclusions: [], complete: true, state: complete });
    expect(resolved.resolution.results).toMatchObject([{ status: "fixed", reason: "deleted" }]);
    expect(complete.fixed).toEqual([fingerprint]);

    const partial = state([
      row({ repo: fixture.cwd, last_seen_head: fixture.head, current_blob: blob, original_blob: blob }),
    ]);
    const partialResult = await persistScanFindings({
      ...input,
      exclusions: [],
      complete: false,
      state: partial,
    });
    expect(partialResult.resolution.results).toEqual([]);
    expect(partial.fixed).toEqual([]);

    const excluded = state([
      row({ repo: fixture.cwd, last_seen_head: fixture.head, current_blob: blob, original_blob: blob }),
    ]);
    const excludedResult = await persistScanFindings({
      ...input,
      exclusions: [{ file: "src/a.ts" }],
      complete: true,
      state: excluded,
    });
    expect(excludedResult.resolution.results).toEqual([]);
    expect(excluded.fixed).toEqual([]);

    const unreadable = state([
      row({ repo: fixture.cwd, last_seen_head: fixture.head, current_blob: blob, original_blob: blob }),
    ]);
    const unreadableResult = await persistScanFindings(
      { ...input, exclusions: [], complete: true, state: unreadable },
      {
        reader: {
          async readCurrent() {
            return { status: "unavailable" } as const;
          },
          async readBlob() {
            return { status: "unavailable" } as const;
          },
          pathsForBlob: () => [],
        },
      },
    );
    expect(unreadableResult.resolution.results.map((result) => result.status)).toEqual(["unavailable"]);
    expect(unreadable.fixed).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

test("resolves unique unchanged-blob rename only inside reviewed scope", async () => {
  const fixture = await repo({ "src/new.ts": "same\n" });
  try {
    const blob = await git(fixture.cwd, ["rev-parse", `${fixture.head}:src/new.ts`]);
    const unique = state([
      row({
        repo: fixture.cwd,
        current_path: "src/old.ts",
        current_blob: blob,
        original_blob: blob,
      }),
    ]);
    const result = await persistScanFindings({
      runId: "run",
      repo: fixture.cwd,
      head: fixture.head,
      files: ["src/new.ts"],
      exclusions: [],
      findings: [],
      complete: true,
      state: unique,
      now,
      owner: "owner",
      leaseNow: () => now,
    });
    expect(result.resolution.moved).toBe(1);
    expect(unique.inputs[0]).toMatchObject({ current_path: "src/new.ts", current_blob: blob });
    const ambiguous = state([
      row({
        repo: fixture.cwd,
        current_path: "src/old.ts",
        current_blob: blob,
        original_blob: blob,
      }),
    ]);
    await persistScanFindings({
      runId: "run",
      repo: fixture.cwd,
      head: fixture.head,
      files: [],
      exclusions: [],
      findings: [],
      complete: true,
      state: ambiguous,
      now,
      owner: "owner",
      leaseNow: () => now,
    });
    expect(ambiguous.inputs).toEqual([]);
    expect(ambiguous.fixed).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

test("keeps StateDb path identity separate from GitHub issues and returns rejections", async () => {
  const fixture = await repo({ "src/a.ts": "one\n" });
  try {
    const db = state();
    const result = await persistScanFindings(
      {
        runId: "run",
        repo: fixture.cwd,
        head: fixture.head,
        files: ["src/a.ts"],
        exclusions: [],
        findings: [finding()],
        complete: true,
        state: db,
        now,
        owner: "owner",
        leaseNow: () => now,
      },
      {
        githubRepo: "Owner/Name",
        issues: true,
        vcs: {
          async listIssues(repo) {
            expect(repo).toBe("owner/name");
            return { issues: [], complete: true };
          },
          async createIssue() {
            throw new Error("GitHub rejected");
          },
          async updateIssue() {
            throw new Error("unexpected");
          },
        },
      },
    );
    expect(result.issues?.errors).toContainEqual(
      expect.objectContaining({ operation: "create", message: "GitHub rejected" }),
    );
    expect(db.issueUpdates).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

test("aborts during prior resolution before later persistence effects", async () => {
  const fixture = await repo({ "src/a.ts": "one\n" });
  try {
    const blob = await git(fixture.cwd, ["rev-parse", `${fixture.head}:src/a.ts`]);
    const db = state([row({ repo: fixture.cwd, current_blob: blob, original_blob: blob })]);
    const controller = new AbortController();
    const reason = new Error("stop resolution");
    await expect(
      persistScanFindings(
        {
          runId: "run",
          repo: fixture.cwd,
          head: fixture.head,
          files: ["src/a.ts"],
          exclusions: [],
          findings: [finding()],
          complete: true,
          state: db,
          now,
          owner: "owner",
          leaseNow: () => now,
          signal: controller.signal,
        },
        {
          reader: {
            async readCurrent() {
              controller.abort(reason);
              return { status: "present", oid: blob, text: "one\n" };
            },
            async readBlob() {
              return { status: "present", oid: blob, text: "one\n" };
            },
            pathsForBlob: () => [],
          },
        },
      ),
    ).rejects.toBe(reason);
    expect(db.fixed).toEqual([]);
    expect(db.inputs).toEqual([]);
    expect(db.issueUpdates).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

test("skips all issue mutations when the scan lease is lost", async () => {
  const fixture = await repo({ "src/a.ts": "one\n" });
  try {
    const db = state();
    db.renewScanLease = () => false;
    const calls: string[] = [];
    const result = await persistScanFindings(
      {
        runId: "run",
        repo: fixture.cwd,
        head: fixture.head,
        files: ["src/a.ts"],
        exclusions: [],
        findings: [finding()],
        complete: true,
        state: db,
        now,
        owner: "owner",
        leaseNow: () => now,
      },
      {
        githubRepo: "owner/repo",
        issues: true,
        vcs: {
          async listIssues() {
            calls.push("list");
            return { issues: [], complete: true };
          },
          async createIssue() {
            calls.push("create");
            throw new Error("unexpected");
          },
          async updateIssue() {
            calls.push("update");
            throw new Error("unexpected");
          },
        },
      },
    );
    expect(calls).toEqual([]);
    expect(result.diagnostics).toContain("scan lease lost; issues skipped");
  } finally {
    await fixture.cleanup();
  }
});

test("uses canonical issue repos while retaining local issue metadata ownership", async () => {
  const fixture = await repo({ "src/a.ts": "one\n", "gone.ts": "gone\n" });
  try {
    const blob = await git(fixture.cwd, ["rev-parse", `${fixture.head}:src/a.ts`]);
    const goneBlob = await git(fixture.cwd, ["rev-parse", `${fixture.head}:gone.ts`]);
    const active = row({
      repo: fixture.cwd,
      current_blob: blob,
      original_blob: blob,
      issue_number: 1,
      issue_url: "https://example.test/1",
      issue_state: "open",
    });
    const activeDb = state([active]);
    const activeCalls: string[] = [];
    await persistScanFindings(
      {
        runId: "active",
        repo: fixture.cwd,
        head: fixture.head,
        files: ["src/a.ts"],
        exclusions: [],
        findings: [],
        complete: true,
        state: activeDb,
        now,
        owner: "owner",
        leaseNow: () => now,
      },
      {
        githubRepo: "Owner/Repo",
        issues: true,
        reader: {
          async readCurrent() {
            return { status: "present", oid: blob, text: "one\n" };
          },
          async readBlob() {
            return { status: "present", oid: blob, text: "one\n" };
          },
          pathsForBlob: () => [],
        },
        vcs: {
          async listIssues(repo) {
            activeCalls.push(repo);
            return {
              issues: [
                {
                  number: 1,
                  title: "Title",
                  body: `${scanIssueMarker("owner/repo", fingerprint)}\n\n${scanIssueManagedBody(active)}`,
                  state: "open",
                  html_url: "https://example.test/1",
                  updated_at: now,
                },
              ],
              complete: true,
            };
          },
          async createIssue() {
            throw new Error("unexpected");
          },
          async updateIssue(repo, number, patch) {
            activeCalls.push(repo);
            return {
              number,
              title: patch.title ?? "Title",
              body: patch.body ?? "existing",
              state: patch.state ?? "open",
              html_url: `https://example.test/${number}`,
              updated_at: now,
            };
          },
        },
      },
    );
    expect(activeCalls).toEqual(["owner/repo"]);
    expect(activeDb.issueUpdates).toEqual([]);
    await rm(join(fixture.cwd, "gone.ts"));
    await git(fixture.cwd, ["add", "-A"]);
    await git(fixture.cwd, ["commit", "-qm", "delete"]);
    const head = await git(fixture.cwd, ["rev-parse", "HEAD"]);

    const fixedFingerprint = "b".repeat(64);
    const fixedDb = state([
      row({
        repo: fixture.cwd,
        fingerprint: fixedFingerprint,
        last_seen_head: fixture.head,
        current_path: "gone.ts",
        current_blob: goneBlob,
        original_blob: goneBlob,
        issue_number: 2,
        issue_url: "https://example.test/2",
        issue_state: "open",
      }),
    ]);
    const fixedCalls: string[] = [];
    const result = await persistScanFindings(
      {
        runId: "fixed",
        repo: fixture.cwd,
        head,
        files: ["src/a.ts"],
        exclusions: [],
        findings: [],
        complete: true,
        state: fixedDb,
        now,
        owner: "owner",
        leaseNow: () => now,
      },
      {
        githubRepo: "Owner/Repo",
        issues: true,
        reader: {
          async readCurrent() {
            return { status: "missing" };
          },
          async readBlob() {
            return { status: "present", oid: "a".repeat(40), text: "one\n" };
          },
          pathsForBlob: () => [],
        },
        vcs: {
          async listIssues(repo) {
            fixedCalls.push(repo);
            return {
              issues: [
                {
                  number: 2,
                  title: "Title",
                  body: `${scanIssueMarker("owner/repo", fixedFingerprint)}\n\n${scanIssueManagedBody(row({ fingerprint: fixedFingerprint }))}`,
                  state: "open",
                  html_url: "https://example.test/2",
                  updated_at: now,
                },
              ],
              complete: true,
            };
          },
          async createIssue() {
            throw new Error("unexpected");
          },
          async updateIssue(repo) {
            fixedCalls.push(repo);
            throw new Error("close rejected");
          },
        },
      },
    );
    expect(fixedCalls).toEqual(["owner/repo", "owner/repo"]);
    expect(result.issues?.errors).toContainEqual(
      expect.objectContaining({ operation: "close", message: "close rejected" }),
    );
    expect(fixedDb.issueUpdates).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

test("re-reported findings remain active while genuinely deleted findings close", async () => {
  const fixture = await repo({ "src/a.ts": "one\n", "gone-a.ts": "gone a\n", "gone-b.ts": "gone b\n" });
  try {
    const aBlob = await git(fixture.cwd, ["rev-parse", `${fixture.head}:gone-a.ts`]);
    const bBlob = await git(fixture.cwd, ["rev-parse", `${fixture.head}:gone-b.ts`]);
    const fixedFingerprint = "b".repeat(64);
    await rm(join(fixture.cwd, "gone-a.ts"));
    await rm(join(fixture.cwd, "gone-b.ts"));
    await git(fixture.cwd, ["add", "-A"]);
    await git(fixture.cwd, ["commit", "-qm", "delete findings"]);
    const head = await git(fixture.cwd, ["rev-parse", "HEAD"]);
    const db = state([
      row({
        repo: fixture.cwd,
        last_seen_head: fixture.head,
        current_path: "gone-a.ts",
        current_blob: aBlob,
        original_blob: aBlob,
      }),
      row({
        repo: fixture.cwd,
        fingerprint: fixedFingerprint,
        last_seen_head: fixture.head,
        current_path: "gone-b.ts",
        current_blob: bBlob,
        original_blob: bBlob,
        issue_number: 2,
      }),
    ]);
    const updates: { number: number; patch: { state?: string } }[] = [];
    const result = await persistScanFindings(
      {
        runId: "run",
        repo: fixture.cwd,
        head,
        files: ["src/a.ts"],
        exclusions: [],
        findings: [finding()],
        complete: true,
        state: db,
        now,
        owner: "owner",
        leaseNow: () => now,
      },
      {
        githubRepo: "owner/repo",
        issues: true,
        reader: {
          async readCurrent() {
            return { status: "missing" as const };
          },
          async readBlob(oid) {
            return { status: "present" as const, oid, text: "gone\n" };
          },
          pathsForBlob: () => [],
        },
        vcs: {
          async listIssues() {
            return {
              issues: [
                {
                  number: 1,
                  title: "Title",
                  body: `${scanIssueMarker("owner/repo", fingerprint)}\n\n${scanIssueManagedBody(row())}`,
                  state: "open",
                  html_url: "https://example.test/1",
                  updated_at: now,
                },
                {
                  number: 2,
                  title: "Title",
                  body: `${scanIssueMarker("owner/repo", fixedFingerprint)}\n\n${scanIssueManagedBody(row({ fingerprint: fixedFingerprint }))}`,
                  state: "open",
                  html_url: "https://example.test/2",
                  updated_at: now,
                },
              ],
              complete: true,
            };
          },
          async createIssue() {
            throw new Error("unexpected");
          },
          async updateIssue(_repo, number, patch) {
            updates.push({ number, patch });
            return {
              number,
              title: patch.title ?? "Title",
              body: patch.body ?? "",
              state: patch.state ?? "open",
              html_url: `https://example.test/${number}`,
              updated_at: now,
            };
          },
        },
      },
    );
    expect(
      db.listOpenScanFindings(fixture.cwd).find((value) => value.fingerprint === fingerprint)?.status,
    ).toBe("open");
    expect(result.issues).toMatchObject({ status: "ok", closed: [2] });
    expect(updates.find(({ number }) => number === 1)?.patch.state).toBeUndefined();
    expect(updates.find(({ number }) => number === 2)?.patch.state).toBe("closed");
  } finally {
    await fixture.cleanup();
  }
});

test("rejects missing fingerprints before ownership or persistence", async () => {
  const fixture = await repo({ "src/a.ts": "one\n" });
  try {
    const db = state();
    const missing = finding() as Omit<Finding, "fingerprint"> & { fingerprint: string | undefined };
    missing.fingerprint = undefined;
    await expect(
      persistScanFindings({
        runId: "run",
        repo: fixture.cwd,
        head: fixture.head,
        files: ["src/a.ts"],
        exclusions: [],
        findings: [missing as Finding],
        complete: true,
        state: db,
        now,
        owner: "owner",
        leaseNow: () => now,
      }),
    ).rejects.toThrow("missing scan finding fingerprint");
    expect(db.inputs).toEqual([]);
    expect(db.fixed).toEqual([]);
    expect(db.issueUpdates).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

test("drains fixed issue closure backlog across complete scans", async () => {
  const fixture = await repo({ "src/a.ts": "one\n", "gone.ts": "gone\n" });
  try {
    const goneBlob = await git(fixture.cwd, ["rev-parse", `${fixture.head}:gone.ts`]);
    await rm(join(fixture.cwd, "gone.ts"));
    await git(fixture.cwd, ["add", "-A"]);
    await git(fixture.cwd, ["commit", "-qm", "delete"]);
    const head = await git(fixture.cwd, ["rev-parse", "HEAD"]);
    const rows = Array.from({ length: 101 }, (_, index) =>
      row({
        repo: fixture.cwd,
        fingerprint: index.toString(16).padStart(64, "0"),
        last_seen_head: fixture.head,
        current_path: "gone.ts",
        current_blob: goneBlob,
        original_blob: goneBlob,
        issue_number: index + 1,
        issue_url: `https://example.test/${index + 1}`,
        issue_state: "open",
      }),
    );
    const db = state(rows);
    const closed: number[] = [];
    const vcs = {
      async listIssues() {
        return {
          complete: true,
          issues: rows.map((entry) => ({
            number: entry.issue_number as number,
            title: "Title",
            body: `${scanIssueMarker("owner/repo", entry.fingerprint)}\n\n${scanIssueManagedBody(entry)}`,
            state: "open" as const,
            html_url: entry.issue_url as string,
            updated_at: now,
          })),
        };
      },
      async createIssue() {
        throw new Error("unexpected");
      },
      async updateIssue(_repo: string, number: number, patch: { state?: "open" | "closed" }) {
        if (patch.state === "closed") closed.push(number);
        return {
          number,
          title: "Title",
          body: "",
          state: patch.state ?? "open",
          html_url: `https://example.test/${number}`,
          updated_at: now,
        };
      },
    };
    const input = {
      repo: fixture.cwd,
      head,
      files: ["src/a.ts"],
      exclusions: [],
      findings: [],
      complete: true,
      state: db,
      now,
      owner: "owner",
      leaseNow: () => now,
    };

    await persistScanFindings({ ...input, runId: "first" }, { githubRepo: "owner/repo", issues: true, vcs });
    expect(closed).toHaveLength(100);
    expect(db.listFixedScanFindingsWithOpenIssues(fixture.cwd, 100)).toHaveLength(1);

    await persistScanFindings({ ...input, runId: "second" }, { githubRepo: "owner/repo", issues: true, vcs });
    expect(closed).toHaveLength(101);
    expect(db.listFixedScanFindingsWithOpenIssues(fixture.cwd, 100)).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});
