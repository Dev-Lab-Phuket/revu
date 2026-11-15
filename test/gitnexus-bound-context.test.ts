import { expect, test } from "bun:test";
import { GitNexusContextProvider } from "../src/context/gitnexus.ts";
import type { GitNexusGraphBinding } from "../src/context/gitnexus-snapshot.ts";
import type { ReviewInput } from "../src/types.ts";

const input: ReviewInput = {
  repo: "/primary",
  cwd: "/review",
  mode: "pr",
  base_sha: "a".repeat(40),
  head_sha: "b".repeat(40),
  changed_files: ["src/a.ts", ".gitignore"],
  hunks: [],
};
const envelope = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
function binding(known = true) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  let usable = true;
  const graph: GitNexusGraphBinding = {
    identity: {
      version: 1,
      sourceRepo: input.repo,
      headSha: input.head_sha,
      treeOid: "c".repeat(40),
      analyzerIdentity: "test",
    },
    cacheIdentity: "stable",
    coverage: [
      { file: "src/a.ts", applicability: "source", eligibility: "eligible" },
      { file: ".gitignore", applicability: "outside", eligibility: "excluded" },
    ],
    ingestion: { status: known ? "known" : "unknown", files: known ? ["src/a.ts"] : [] },
    isUsable: () => usable,
    async withSession(work) {
      if (!usable) throw new Error("invalid");
      return work(
        async (name, args) => {
          calls.push({ name, args });
          if (name === "detect_changes")
            return envelope({
              changed_symbols: [{ uid: "a", filePath: "src/a.ts", name: "a", type: "Function" }],
            });
          return envelope({
            target: { id: "a" },
            risk: "LOW",
            epistemic: "exact",
            summary: { direct: 1 },
            byDepthCounts: { "1": 1 },
            byDepth: { "1": [{ filePath: "src/caller.ts", line: 1, excerpt: "a()" }] },
            affected_processes: [],
          });
        },
        () => 60_000,
      );
    },
    async dispose() {
      usable = false;
      return [];
    },
  };
  return { graph, calls };
}

test("bound provider routes discovery and impact without primary overrides, excluding metadata", async () => {
  const { graph, calls } = binding();
  const report = await new GitNexusContextProvider({
    prSnapshot: { status: "ready", binding: graph },
  }).riskReport(input);
  expect(report.status).toBe("ok");
  expect(report.entries[0]?.fan_in).toBe(1);
  expect(calls.map((call) => call.name)).toEqual(["detect_changes", "impact"]);
  expect(
    calls.every((call) => !("repo" in call.args) && !("scope" in call.args) && !("base_ref" in call.args)),
  ).toBe(true);
});

test("unknown ingestion stays partial with measured fan-in under valid provenance", async () => {
  const { graph, calls } = binding(false);
  const report = await new GitNexusContextProvider({
    prSnapshot: { status: "ready", binding: graph },
  }).riskReport(input);
  expect(report.status).toBe("partial");
  expect(report.entries[0]?.fan_in).toBe(1);
  expect(calls.map((call) => call.name)).toEqual(["detect_changes", "impact"]);
  expect(graph.isUsable()).toBe(true);
});

test("unavailable and invalid snapshots never fall through to primary launcher", async () => {
  const unavailable = await new GitNexusContextProvider({
    launcher: "/primary/sentinel",
    prSnapshot: { status: "unavailable", code: "timeout", detail: "preparation timed out" },
  }).riskReport(input);
  expect(unavailable.notes?.join(" ")).toContain("timeout");
  const { graph, calls } = binding();
  await graph.dispose();
  expect(
    (await new GitNexusContextProvider({ prSnapshot: { status: "ready", binding: graph } }).riskReport(input))
      .status,
  ).toBe("unavailable");
  expect(calls).toEqual([]);
});

test("not-applicable and explicit outside-only coverage produce empty ok risk", async () => {
  const skipped = await new GitNexusContextProvider({
    prSnapshot: { status: "not-applicable", reason: "metadata only" },
  }).riskReport(input);
  expect(skipped.status).toBe("ok");
  expect(skipped.entries).toEqual([]);
  const { graph, calls } = binding();
  const outside = await new GitNexusContextProvider({
    prSnapshot: { status: "ready", binding: graph },
  }).riskReport({ ...input, changed_files: [".gitignore"] });
  expect(outside.status).toBe("ok");
  expect(calls).toEqual([]);
});

test("missing ingestion membership and empty discoveries never imply source irrelevance", async () => {
  const fixture = binding();
  const missing: GitNexusGraphBinding = { ...fixture.graph, ingestion: { status: "known", files: [] } };
  const partial = await new GitNexusContextProvider({
    prSnapshot: { status: "ready", binding: missing },
  }).riskReport(input);
  expect(partial.status).toBe("partial");
  expect(partial.entries[0]?.fan_in).toBe(1);
  const empty: GitNexusGraphBinding = {
    ...fixture.graph,
    async withSession(work) {
      return work(
        async () => envelope({ changed_symbols: [] }),
        () => 60_000,
      );
    },
  };
  const undiscovered = await new GitNexusContextProvider({
    prSnapshot: { status: "ready", binding: empty },
  }).riskReport(input);
  expect(undiscovered.status).toBe("partial");
  expect(undiscovered.notes?.join(" ")).toContain("uncovered=src/a.ts");
});

test("active bound risk session receives provider abort and settles without primary fallback", async () => {
  const controller = new AbortController();
  const fixture = binding();
  let started!: () => void;
  const active = new Promise<void>((resolve) => {
    started = resolve;
  });
  let observed: AbortSignal | undefined;
  let settled = false;
  const graph: GitNexusGraphBinding = {
    ...fixture.graph,
    async withSession(_work, options) {
      observed = options.signal;
      started();
      try {
        return await new Promise<never>((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
        });
      } finally {
        settled = true;
      }
    },
  };
  const provider = new GitNexusContextProvider({
    signal: controller.signal,
    launcher: "/primary/sentinel",
    prSnapshot: { status: "ready", binding: graph },
  });
  const pending = provider.riskReport(input);
  await active;
  expect(observed).toBe(controller.signal);
  const reason = new Error("owner cancelled risk");
  controller.abort(reason);
  const report = await pending;
  expect(settled).toBe(true);
  expect(report.status).toBe("unavailable");
  expect(report.notes?.join(" ")).toContain("owner cancelled risk");
  expect(controller.signal.reason).toBe(reason);
  expect(fixture.calls).toEqual([]);
  await expect(
    provider.callerEvidence(input, input.changed_files, {
      maxSymbols: 1,
      maxSitesPerSymbol: 1,
      maxBytes: 100,
    }),
  ).rejects.toBe(reason);
});

test("installed impact shape proves bound risk counts without inventing caller locations", async () => {
  const fixture = binding();
  const graph: GitNexusGraphBinding = {
    ...fixture.graph,
    async withSession(work) {
      return work(
        async (name) => {
          if (name === "detect_changes")
            return envelope({
              changed_symbols: [
                { uid: "Function:src/a.ts:a", filePath: "src/a.ts", name: "a", type: "Function" },
              ],
            });
          const value = {
            target: { id: "Function:src/a.ts:a" },
            risk: "LOW",
            epistemic: "exact",
            summary: { direct: 1 },
            byDepthCounts: { "1": 1 },
            byDepth: {
              "1": [
                {
                  id: "Function:src/caller.js:calculate",
                  name: "calculate",
                  type: "Function",
                  filePath: "src/caller.js",
                },
              ],
            },
            affected_processes: [],
          };
          return {
            content: [
              {
                type: "text",
                text: `${JSON.stringify(value)}\n\n---\n**Next:** Review d=1 items first (WILL BREAK). To check affected execution flows, READ gitnexus://repo/private-graph/processes.`,
              },
            ],
          };
        },
        () => 60_000,
      );
    },
  };
  const provider = new GitNexusContextProvider({ prSnapshot: { status: "ready", binding: graph } });
  const risk = await provider.riskReport(input);
  expect(risk.status).toBe("ok");
  expect(risk.entries[0]?.fan_in).toBe(1);
  const callers = await provider.callerEvidence(input, ["src/a.ts"], {
    maxSymbols: 8,
    maxSitesPerSymbol: 8,
    maxBytes: 1000,
  });
  expect(callers.status).toBe("partial");
  expect(callers.symbols[0]?.sites).toEqual([]);
  expect(callers.symbols[0]?.missing).toBe(true);
});
test("missing caller excerpts never excuse inexact bound graph proof", async () => {
  const failures: Record<string, unknown>[] = [
    { partial: true },
    { truncated: true },
    { epistemic: "lower-bound" },
    { byDepthCounts: { "1": 2 } },
    { affected_processes: [{ unexpected: "invalid flow" }] },
  ];
  for (const failure of failures) {
    const fixture = binding();
    const graph: GitNexusGraphBinding = {
      ...fixture.graph,
      async withSession(work) {
        return work(
          async (name) => {
            if (name === "detect_changes")
              return envelope({
                changed_symbols: [{ uid: "a", filePath: "src/a.ts", name: "a", type: "Function" }],
              });
            return envelope({
              target: { id: "a" },
              risk: "LOW",
              epistemic: "exact",
              summary: { direct: 1 },
              byDepthCounts: { "1": 1 },
              byDepth: { "1": [{ id: "caller", name: "calculate", filePath: "src/caller.js" }] },
              affected_processes: [],
              ...failure,
            });
          },
          () => 60_000,
        );
      },
    };
    const provider = new GitNexusContextProvider({ prSnapshot: { status: "ready", binding: graph } });
    const report = await provider.riskReport(input);
    expect(report.status).toBe("partial");
    expect(report.entries[0]?.fan_in).toBe(-1);
    expect(report.entries[0]?.priority).not.toBe("high");
  }
});
