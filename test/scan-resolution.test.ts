import { expect, test } from "bun:test";
import {
  type ScanBlobMapper,
  type ScanBlobRead,
  type ScanBlobReader,
  resolveScanFinding,
  resolveScanFindings,
} from "../src/scan/resolve.ts";
import type { ScanFindingRow } from "../src/state/db.ts";

const oid = (char: string) => char.repeat(40);
const present = (value = oid("a"), text = "one\ntwo\nthree\n"): ScanBlobRead => ({
  status: "present",
  oid: value,
  text,
});
const missing = (): ScanBlobRead => ({ status: "missing" });
const unavailable = (): ScanBlobRead => ({ status: "unavailable" });

function finding(overrides: Partial<ScanFindingRow> = {}): ScanFindingRow {
  return {
    id: "scan-1",
    repo: "owner/repo",
    fingerprint: "fingerprint",
    first_run_id: "run-1",
    last_run_id: "run-1",
    first_seen_head: oid("h"),
    last_seen_head: oid("h"),
    original_path: "a.ts",
    original_blob: oid("a"),
    original_line: 2,
    original_end_line: null,
    current_path: "a.ts",
    current_blob: oid("a"),
    current_line: 2,
    current_end_line: null,
    rule_id: "rule",
    source: "correctness",
    kind: "bug",
    severity: "high",
    title: "title",
    body: "body",
    suggestion: "suggestion",
    confidence: 1,
    verdict: "real",
    owner: "@owner",
    owner_source: "codeowners",
    status: "open",
    created_at: "2026-01-01",
    updated_at: "2026-01-01",
    fixed_at: null,
    issue_number: 7,
    issue_url: "https://example.test/issues/7",
    issue_state: "open",
    ...overrides,
  };
}

function reader(
  current: ScanBlobRead,
  old: ScanBlobRead = present(),
  paths?: readonly string[],
): ScanBlobReader {
  return {
    async readCurrent() {
      return current;
    },
    async readBlob() {
      return old;
    },
    pathsForBlob: () => paths,
  };
}

const map =
  (
    points: Record<
      number,
      { line: number; status: "unchanged" | "moved" | "in_changed_hunk" | "deleted" }
    > = {},
  ): ScanBlobMapper =>
  async () => ({
    status: "changed",
    newPath: null,
    mapLine: (line) => points[line] ?? { line, status: "unchanged" },
  });

test("resolves unchanged and authoritative rename before ambiguous same-blob paths", async () => {
  expect((await resolveScanFinding(finding(), reader(present()), map())).status).toBe("unchanged");
  const renamed: ScanBlobReader = {
    async readCurrent(path) {
      return path === "renamed.ts" ? present() : missing();
    },
    async readBlob() {
      return present();
    },
    pathsForBlob: () => ["first.ts", "second.ts"],
  };
  expect(
    await resolveScanFinding(finding({ current_path: "old.ts" }), renamed, map(), true, {
      status: "renamed",
      path: "renamed.ts",
    }),
  ).toMatchObject({ status: "moved", current_path: "renamed.ts" });
});

test("requires explicit deleted fate to resolve a missing path", async () => {
  const source = reader(missing(), present(), []);
  expect((await resolveScanFinding(finding(), source, map(), true, { status: "deleted" })).status).toBe(
    "fixed",
  );
  expect((await resolveScanFinding(finding(), source, map(), true)).status).toBe("unavailable");
  expect((await resolveScanFinding(finding(), source, map(), true, { status: "unknown" })).status).toBe(
    "unavailable",
  );
  expect((await resolveScanFinding(finding(), source, map(), false, { status: "deleted" })).status).toBe(
    "unavailable",
  );
});

test("unreadable, oversized, and binary evidence stays unavailable", async () => {
  let fallback = false;
  const unreadable: ScanBlobReader = {
    async readCurrent() {
      return unavailable();
    },
    async readBlob() {
      return present();
    },
    pathsForBlob() {
      fallback = true;
      return ["renamed.ts"];
    },
  };
  expect((await resolveScanFinding(finding(), unreadable, map(), true)).status).toBe("unavailable");
  expect(fallback).toBeFalse();
  expect(
    (await resolveScanFinding(finding(), reader(present(oid("a"), "one\0two")), map(), true)).status,
  ).toBe("unavailable");
  expect(
    (await resolveScanFinding(finding(), reader(present(oid("a"), "x".repeat(2_000_000))), map(), true))
      .status,
  ).toBe("unavailable");
});

test("maps renamed edits and forwards batch path fates", async () => {
  const source: ScanBlobReader = {
    async readCurrent(path) {
      return path === "renamed.ts" ? present(oid("b"), "zero\none\ntwo\nthree\n") : missing();
    },
    async readBlob() {
      return present();
    },
  };
  const rows = [
    finding({ fingerprint: "moved", current_path: "old.ts" }),
    finding({ id: "deleted", fingerprint: "deleted", current_path: "deleted.ts" }),
    finding({ id: "unknown", fingerprint: "unknown", current_path: "unknown.ts" }),
  ];
  const result = await resolveScanFindings(
    rows,
    source,
    map({ 2: { line: 3, status: "moved" } }),
    true,
    new Map([
      ["moved", { status: "renamed", path: "renamed.ts" }],
      ["deleted", { status: "deleted" }],
      ["unknown", { status: "unknown" }],
    ]),
  );
  expect(result).toMatchObject([
    { status: "moved", current_path: "renamed.ts", line: 3 },
    { status: "fixed", reason: "deleted" },
    { status: "unavailable", reason: "rename" },
  ]);
});

test("validates persisted coordinates against old text and mapped coordinates against current text", async () => {
  const oldText = "old\n".repeat(100);
  const currentText = "current\n".repeat(70);
  const range = finding({ current_blob: oid("a"), current_line: 90, current_end_line: 100 });
  expect(
    await resolveScanFinding(
      range,
      reader(present(oid("b"), currentText), present(oid("a"), oldText)),
      async () => ({
        status: "changed",
        newPath: null,
        mapLine: (line) => ({ line: line === 100 ? 70 : line - 35, status: "moved" as const }),
      }),
    ),
  ).toMatchObject({ status: "moved", line: 55, end_line: 70 });

  let mapperCalled = false;
  const mapper: ScanBlobMapper = async () => {
    mapperCalled = true;
    return { status: "changed", newPath: null, mapLine: (line) => ({ line, status: "moved" as const }) };
  };
  expect(
    (await resolveScanFinding(range, reader(present(oid("b"), currentText), present()), mapper)).status,
  ).toBe("unavailable");
  expect(mapperCalled).toBeFalse();

  expect(
    (
      await resolveScanFinding(
        range,
        reader(present(oid("b"), currentText), present(oid("a"), oldText)),
        async () => ({
          status: "changed",
          newPath: null,
          mapLine: (line) => ({ line: line - 19, status: "moved" as const }),
        }),
      )
    ).status,
  ).toBe("unavailable");
  expect((await resolveScanFinding(range, reader(present(oid("a"), currentText)), map())).status).toBe(
    "unavailable",
  );
  expect(
    (await resolveScanFinding(range, reader(present(oid("b"), currentText), unavailable()), map())).status,
  ).toBe("unavailable");
});
