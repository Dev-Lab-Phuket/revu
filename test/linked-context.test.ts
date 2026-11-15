import { expect, test } from "bun:test";
import { GitContextProvider } from "../src/context/git.ts";
import { GitNexusContextProvider } from "../src/context/gitnexus.ts";
import {
  LINKED_MAX_CONSUMERS_PER_REPO,
  LINKED_MAX_DIAGNOSTICS,
  LINKED_MAX_REPOS,
  LINKED_MAX_SYMBOLS,
  LINKED_SEARCH_MAX_BYTES,
  type LinkedCommandRunner,
  collectLinkedTargets,
  linkedConsumers,
} from "../src/context/linked.ts";
import type { ContextProvider } from "../src/context/provider.ts";
import { runLinkedStage } from "../src/stages/linked.ts";
import type { ReviewInput } from "../src/types.ts";

const input = (text = "+export function beta() {}\n+export const alpha = 1\n"): ReviewInput => ({
  repo: "/review",
  cwd: "/review",
  mode: "branch",
  base_sha: "base",
  head_sha: "head",
  changed_files: ["src/a.ts"],
  hunks: [{ file: "src/a.ts", new_start: 2, new_lines: 2, added_lines: [2, 3], text }],
});
const inputAt = (file: string, text: string): ReviewInput => ({
  ...input(text),
  changed_files: [file],
  hunks: [{ file, new_start: 1, new_lines: 1, added_lines: [1], text }],
});
const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
const runner =
  (search = "b.ts:2: alpha()\na.ts:4: beta()\n"): LinkedCommandRunner =>
  async (_cwd, argv) => {
    if (argv[0] === "rg") return ok(search);
    if (argv[2] === "--is-inside-work-tree") return ok("true\n");
    if (argv[2] === "HEAD") return ok("0123456789012345678901234567890123456789\n");
    if (argv[1] === "branch") return ok("main\n");
    if (argv[1] === "status") return ok();
    return ok();
  };

test("extracts deterministic exported JS/TS targets and caps them", () => {
  const targets = collectLinkedTargets(
    input("-export { zebra, alpha as renamed }\n+export interface Beta {}\n+export const alpha = 1\n"),
  );
  expect(targets).toEqual({
    symbols: ["Beta", "alpha", "renamed", "zebra"],
    diagnostics: [],
    truncated: false,
  });
  const many = collectLinkedTargets(
    input(
      Array.from(
        { length: LINKED_MAX_SYMBOLS + 1 },
        (_, i) => `+export const item${String(i).padStart(2, "0")} = 1`,
      ).join("\n"),
    ),
  );
  expect(many.symbols).toHaveLength(LINKED_MAX_SYMBOLS);
});

test("collects exports from unified-diff context but ignores headers", () => {
  const targets = collectLinkedTargets(
    input(
      " export function changed() {}\n+  return;\n export class ContextClass {\n-  oldMethod() {}\n }\n export type ContextType = { member: string }\n+const changed = true;\n export { local as publicAlias }\n+const adjacent = true;\n-export const removedExport = 1;\n@@ -1,2 +1,2 @@\n--- a/src/a.ts\n+++ b/src/a.ts\n",
    ),
  );
  expect(targets.symbols).toEqual(["ContextClass", "ContextType", "changed", "publicAlias", "removedExport"]);
});

test("collects exported namespace targets and searches aliases", async () => {
  const targets = collectLinkedTargets(
    input(
      "+export * as $Alias from './source'\n export type * as _Types from './types'\n-export as namespace Global\n+export namespace Decl {}\n export declare namespace Declared {}\n-export * as $Alias from './source'\n+export * from './ignored'\n+namespace Local {}\n+import * as Imported from './ignored'\n",
    ),
  );
  expect(targets.symbols).toEqual(["$Alias", "Decl", "Declared", "Global", "_Types"]);

  const quota = collectLinkedTargets(
    input(
      Array.from(
        { length: LINKED_MAX_SYMBOLS + 1 },
        (_, i) => `+export namespace ns${String(i).padStart(2, "0")} {}`,
      ).join("\n"),
    ),
  );
  expect(quota).toMatchObject({ truncated: true });
  expect(quota.symbols).toHaveLength(LINKED_MAX_SYMBOLS);
  expect(quota.symbols).not.toContain("ns25");

  let args: string[] | undefined;
  const evidence = await linkedConsumers(
    input("+export * as $Alias from './source'\n"),
    ["/z"],
    undefined,
    async (cwd, argv) => {
      if (argv[0] === "rg") {
        args = argv;
        return ok("use.ts:1:$Alias()\n");
      }
      return runner()(cwd, argv);
    },
  );
  expect(args).toContain("--word-regexp");
  expect(args).toContain("$Alias");
  expect(args).not.toContain("source");
  expect(evidence.consumers).toEqual([{ repo: "/z", symbol: "$Alias", file: "use.ts", line: 1 }]);
});
test("collects short identifiers and attributes only whole identifier tokens", async () => {
  let args: string[] | undefined;
  const evidence = await linkedConsumers(
    input("+export const x = 1\n+export const $x = 2\n"),
    ["/z"],
    undefined,
    async (cwd, argv) => {
      if (argv[0] === "rg") {
        args = argv;
        return ok("a.ts:1:xx extra\nb.ts:2:x()\nc.ts:3:$x()\n");
      }
      return runner()(cwd, argv);
    },
  );
  expect(args).toContain("--word-regexp");
  expect(evidence.consumers).toEqual([
    { repo: "/z", symbol: "$x", file: "c.ts", line: 3 },
    { repo: "/z", symbol: "x", file: "b.ts", line: 2 },
  ]);
});

test("records every whole exported target once per search row", async () => {
  const evidence = await linkedConsumers(
    input("+export const alpha = 1\n+export const beta = 1\n+export const $alpha = 1\n"),
    ["/z"],
    undefined,
    runner(
      "src/use.ts:4:alpha(); beta(); $alpha(); alphabet();\nsrc/use.ts:4:alpha(); beta(); $alpha(); alphabet();\n",
    ),
  );

  expect(evidence.consumers).toEqual([
    { repo: "/z", symbol: "$alpha", file: "src/use.ts", line: 4 },
    { repo: "/z", symbol: "alpha", file: "src/use.ts", line: 4 },
    { repo: "/z", symbol: "beta", file: "src/use.ts", line: 4 },
  ]);
});

test("applies per-symbol caps after deterministic sorting", async () => {
  const rows = Array.from({ length: 6 }, (_, i) => `src/a.ts:${6 - i}: alpha beta`).join("\n");
  const evidence = await linkedConsumers(input(), ["/z"], undefined, runner(rows));

  expect(evidence).toMatchObject({
    status: "partial",
    truncated: true,
    diagnostics: [
      "/z: alpha consumer matches capped/truncated; lower-bound evidence",
      "/z: beta consumer matches capped/truncated; lower-bound evidence",
    ],
  });
  expect(evidence.consumers).toEqual(
    ["alpha", "beta"].flatMap((symbol) =>
      Array.from({ length: 5 }, (_, i) => ({ repo: "/z", symbol, file: "src/a.ts", line: i + 1 })),
    ),
  );
});

test("marks one capped symbol partial with lower-bound evidence", async () => {
  const rows = Array.from({ length: 6 }, (_, i) => `src/a.ts:${i + 1}: alpha()`).join("\n");
  const evidence = await linkedConsumers(input("+export const alpha = 1\n"), ["/z"], undefined, runner(rows));

  expect(evidence).toMatchObject({
    status: "partial",
    truncated: true,
    diagnostics: ["/z: alpha consumer matches capped/truncated; lower-bound evidence"],
  });
  expect(evidence.consumers).toHaveLength(5);
});

test("does not cap linked-search files across targets", async () => {
  let args: string[] | undefined;
  const rows = [
    ...Array.from({ length: 5 }, (_, i) => `src/use.ts:${i + 1}: alpha()`),
    "src/use.ts:6: beta()",
  ].join("\n");
  const evidence = await linkedConsumers(input(), ["/z"], undefined, async (cwd, argv) => {
    if (argv[0] === "rg") {
      args = argv;
      return ok(rows);
    }
    return runner()(cwd, argv);
  });

  expect(args).not.toContain("--max-count");
  expect(evidence.consumers).toEqual([
    ...Array.from({ length: 5 }, (_, i) => ({
      repo: "/z",
      symbol: "alpha",
      file: "src/use.ts",
      line: i + 1,
    })),
    { repo: "/z", symbol: "beta", file: "src/use.ts", line: 6 },
  ]);
  expect(evidence).toMatchObject({ status: "ok", truncated: false, diagnostics: [] });
});

test("collects path-gated SQL, Rails, and GraphQL schema targets", () => {
  expect(
    collectLinkedTargets(
      inputAt(
        "db/migrations/001_create.sql",
        "+CREATE TABLE public.orders (id int)\n+ALTER TYPE public.OrderStatus ADD VALUE 'paid'\n+DROP MATERIALIZED VIEW public.order_summary\n+CREATE INDEX idx_orders ON orders(id)\n+create_table :widgets\n+add_column :widgets, :state, :string\n",
      ),
    ).symbols,
  ).toEqual(["OrderStatus", "order_summary", "orders", "widgets"]);
  expect(
    collectLinkedTargets(inputAt("src/query.ts", "+CREATE TABLE public.orders (id int)\n")).symbols,
  ).toEqual([]);
  expect(
    collectLinkedTargets(
      inputAt("schema.graphql", "+extend type Product\n+input PurchaseInput\n+scalar DateTime\n"),
    ).symbols,
  ).toEqual(["DateTime", "Product", "PurchaseInput"]);
  expect(collectLinkedTargets(inputAt("src/schema.ts", "+type Product\n")).symbols).toEqual([]);
});

test("filters unsafe schema tokens and reserves schema quota", () => {
  const unsafe = collectLinkedTargets(
    inputAt(
      "db/migrate/001.sql",
      "+CREATE TABLE users (password text)\n+CREATE TABLE abc (id int)\n+CREATE TABLE credentials (token text)\n",
    ),
  );
  expect(unsafe.symbols).toEqual([]);
  const exports = Array.from(
    { length: 30 },
    (_, i) => `+export const api${String(i).padStart(2, "0")} = 1`,
  ).join("\n");
  const targets = collectLinkedTargets(
    inputAt("db/migrate/002.sql", `${exports}\n+CREATE TABLE public.orders (id int)\n`),
  );
  expect(targets).toMatchObject({ truncated: true });
  expect(targets.symbols).toHaveLength(LINKED_MAX_SYMBOLS);
  expect(targets.symbols).toContain("orders");
});

test("uses public export-list aliases as linked targets", async () => {
  const targets = collectLinkedTargets(
    input(
      "+export { local as publicName, foo, type Foo as Bar, spaced   as   Wide }\n+export type { Foo as Bar }\n",
    ),
  );
  expect(targets.symbols).toEqual(["Bar", "Wide", "foo", "publicName"]);
  expect(targets.symbols).not.toContain("local");

  let search: string[] | undefined;
  await linkedConsumers(input("+export { local as publicName }\n"), ["/z"], undefined, async (cwd, argv) => {
    if (argv[0] === "rg") {
      search = argv;
      return ok("src/use.ts:1:publicName()\n");
    }
    return runner()(cwd, argv);
  });
  expect(search).toContain("publicName");
  expect(search).not.toContain("local");
});

test("skips linked repositories with no exported targets", async () => {
  const calls: string[][] = [];
  const evidence = await linkedConsumers(
    input("+const internal = 1\n"),
    ["/z", "/other"],
    undefined,
    async (_cwd, argv) => {
      calls.push(argv);
      throw new Error("must not run");
    },
  );
  expect(evidence).toEqual({
    status: "skipped",
    exact: false,
    symbols: [],
    consumers: [],
    provenance: [],
    diagnostics: [],
    truncated: false,
  });
  expect(calls).toEqual([]);
});

test("returns lower-bound consumers deterministically and rejects unsafe paths", async () => {
  const evidence = await linkedConsumers(
    input(),
    ["/z"],
    undefined,
    runner("../bad.ts:1: alpha()\nz.ts:2: beta()\na.ts:4: beta()\nb.ts:2: alpha()\n"),
  );
  expect(evidence).toMatchObject({
    status: "ok",
    exact: false,
    truncated: false,
    consumers: [
      { repo: "/z", symbol: "alpha", file: "b.ts", line: 2 },
      { repo: "/z", symbol: "beta", file: "a.ts", line: 4 },
      { repo: "/z", symbol: "beta", file: "z.ts", line: 2 },
    ],
  });
  expect(evidence.diagnostics).toContain("/z: dropped unsafe search path");
});

test("marks capped search output as truncated lower-bound evidence", async () => {
  const evidence = await linkedConsumers(
    input(),
    ["/z"],
    undefined,
    runner("x".repeat(LINKED_SEARCH_MAX_BYTES)),
  );
  expect(evidence).toMatchObject({ truncated: true });
  expect(evidence.status).not.toBe("ok");
  expect(evidence.diagnostics).toContain("/z: search output truncated; lower-bound evidence");
});

test("parses the first rg path and line boundary", async () => {
  const evidence = await linkedConsumers(
    input("+export const foo = 1\n"),
    ["/z"],
    undefined,
    runner("src/a.ts:10:const x = foo:11:bar\n"),
  );
  expect(evidence.consumers).toEqual([{ repo: "/z", symbol: "foo", file: "src/a.ts", line: 10 }]);
});

test("preserves exit-one lower-bound diagnostic without false no-consumer claim", async () => {
  const none = await linkedConsumers(input(), ["/z"], undefined, async (_cwd, argv) =>
    argv[0] === "rg" ? { exitCode: 1, stdout: "", stderr: "", timedOut: false } : runner()(_cwd, argv),
  );
  expect(none).toMatchObject({ status: "ok", exact: false, consumers: [] });
  expect(none.status).not.toBe("skipped");
  expect(none.diagnostics).toContain("/z: no textual match; lower-bound evidence, not proof of no consumer");
});

test("degrades errors, timeouts, missing and non-git repos without provenance", async () => {
  for (const result of [
    { exitCode: 2, stdout: "", stderr: "bad", timedOut: false },
    { exitCode: 143, stdout: "", stderr: "", timedOut: true },
  ]) {
    const evidence = await linkedConsumers(input(), ["/z"], undefined, async (_cwd, argv) =>
      argv[0] === "rg" ? result : runner()(_cwd, argv),
    );
    expect(evidence).toMatchObject({ status: "unavailable", exact: false, provenance: [] });
  }
  const missing = await linkedConsumers(input(), ["/z"], undefined, async () => ({
    exitCode: 127,
    stdout: "",
    stderr: "missing",
    timedOut: false,
  }));
  expect(missing).toMatchObject({ status: "unavailable", provenance: [] });
});

test("marks dirty worktrees partial while still searching", async () => {
  const evidence = await linkedConsumers(input(), ["/z"], undefined, async (cwd, argv) =>
    argv[1] === "status" ? ok(" M src/a.ts\n") : runner()(cwd, argv),
  );
  expect(evidence).toMatchObject({
    status: "partial",
    exact: false,
    provenance: [{ repo: "/z", dirty: true }],
  });
  expect(evidence.consumers).toHaveLength(2);
});

test("caps repos, consumers and diagnostics", async () => {
  const rows = Array.from(
    { length: LINKED_MAX_CONSUMERS_PER_REPO + 1 },
    (_, i) => `a.ts:${i + 1}: alpha()`,
  ).join("\n");
  const repos = Array.from({ length: LINKED_MAX_REPOS + 1 }, (_, i) => `/repo${i}`);
  const evidence = await linkedConsumers(input(), repos, undefined, runner(rows));
  expect(evidence).toMatchObject({ truncated: true, exact: false });
  expect(evidence.consumers).toHaveLength(LINKED_MAX_REPOS * 5);
  const noisy = await linkedConsumers(input(), repos, undefined, async (cwd, argv) =>
    argv[1] === "status"
      ? ok(" M a.ts\n")
      : argv[0] === "rg"
        ? ok("../bad.ts:1: alpha()")
        : runner()(cwd, argv),
  );
  expect(noisy).toMatchObject({ truncated: true });
  expect(noisy.diagnostics).toHaveLength(LINKED_MAX_DIAGNOSTICS);

  const multiRows = Array.from({ length: 6 }, (_, i) => `a.ts:${i + 1}: alpha beta`).join("\n");
  const multi = await linkedConsumers(input(), repos.slice(0, -1), undefined, runner(multiRows));
  expect(multi).toMatchObject({ status: "partial", truncated: true });
  expect(multi.diagnostics).toEqual([
    ...Array.from({ length: 4 }, (_, i) => [
      `/repo${i}: alpha consumer matches capped/truncated; lower-bound evidence`,
      `/repo${i}: beta consumer matches capped/truncated; lower-bound evidence`,
    ]).flat(),
    "/repo4: alpha consumer matches capped/truncated; lower-bound evidence",
    "7 more",
  ]);
});

test("Git and GitNexus expose identical optional delegation", async () => {
  const [git, nexus] = await Promise.all([
    new GitContextProvider().linkedConsumers?.(input(), ["/missing"]),
    new GitNexusContextProvider().linkedConsumers?.(input(), ["/missing"]),
  ]);
  expect(git).toEqual(nexus);
  expect(git?.exact).toBe(false);
});

test("propagates exact abort reasons through production linked commands", async () => {
  const controller = new AbortController();
  const reason = new Error("stop linked checkout");
  queueMicrotask(() => controller.abort(reason));

  await expect(linkedConsumers(input(), [process.cwd()], controller.signal)).rejects.toBe(reason);
});

test("propagates pre-aborted linked reasons without starting commands", async () => {
  const controller = new AbortController();
  const reason = new Error("do not inspect");
  controller.abort(reason);
  let called = false;

  await expect(
    linkedConsumers(input(), ["/z"], controller.signal, async () => {
      called = true;
      return ok();
    }),
  ).rejects.toBe(reason);
  expect(called).toBe(false);
});

test("linked stage degrades unavailable providers, errors, and propagates aborts", async () => {
  const unavailable = await runLinkedStage(input(), {} as ContextProvider, ["/z"]);
  expect(unavailable).toMatchObject({ status: "unavailable", exact: false });

  const failed = await runLinkedStage(
    input(),
    {
      linkedConsumers: async () => Promise.reject(new Error("transport failed")),
    } as unknown as ContextProvider,
    ["/z"],
  );
  expect(failed).toMatchObject({ status: "unavailable", exact: false, diagnostics: ["transport failed"] });

  const controller = new AbortController();
  controller.abort("stop");
  await expect(
    runLinkedStage(
      input(),
      { linkedConsumers: async () => Promise.reject(new Error("aborted")) } as unknown as ContextProvider,
      ["/z"],
      controller.signal,
    ),
  ).rejects.toBe("stop");
});
