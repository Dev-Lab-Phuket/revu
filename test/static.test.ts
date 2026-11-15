import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CiStaticRunner,
  ProcessStaticRunner,
  hasFailedBuiltin,
  projectStaticChecks,
  runStaticStage,
} from "../src/stages/static.ts";
import type { ReviewInput } from "../src/types.ts";
import { GhVcsProvider } from "../src/vcs/gh.ts";
import type { CheckRunAnnotation, VcsProvider } from "../src/vcs/provider.ts";

const sha = "a".repeat(40);
const input = (cwd: string): ReviewInput => ({
  repo: "owner/repo",
  cwd,
  mode: "branch",
  base_sha: sha,
  head_sha: sha,
  changed_files: ["src/a file.ts"],
  hunks: [],
});

test("host parses nonzero eslint findings and isolates failures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-static-"));
  const json = JSON.stringify([
    {
      filePath: join(dir, "src/a file.ts"),
      messages: [{ ruleId: "r", line: 2, severity: 2, message: "bad" }],
    },
  ]);
  try {
    await mkdir(join(dir, "src"));
    await writeFile(join(dir, "src/a file.ts"), json);
    const ok = await new ProcessStaticRunner("host").run(
      {
        name: "eslint",
        runner: "host",
        format: "eslint-json",
        cmd: 'bun -e "console.log(await Bun.file(process.argv.at(-1)).text());process.exit(1)" {files}',
      },
      input(dir),
    );
    expect(ok.status).toBe("ok");
    expect(ok.detail).toBe("exited 1");
    expect(ok.findings[0]).toMatchObject({ file: "src/a file.ts", line: 2, rule_id: "static:eslint:r" });
    const results = await runStaticStage(
      [
        {
          name: "ok",
          runner: "host",
          format: "eslint-json",
          cmd: 'bun -e "console.log(await Bun.file(process.argv.at(-1)).text())" {files}',
        },
        { name: "bad", runner: "host", format: "nope", cmd: 'bun -e "console.log([])" {files}' },
      ],
      input(dir),
    );
    expect(
      results.filter((item) => item.tool === "ok" || item.tool === "bad").map((item) => item.status),
    ).toEqual(["ok", "failed"]);
    expect(
      (
        await new ProcessStaticRunner("host").run(
          { name: "x", runner: "host", format: "eslint-json", cmd: "missing-bin {files}" },
          input(dir),
        )
      ).status,
    ).toBe("failed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("static children omit Context7 without changing host", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-static-env-"));
  const previous = process.env.CONTEXT7_API_KEY;
  const sentinel = "context7-static-sentinel";
  try {
    await mkdir(join(dir, "src"));
    await writeFile(join(dir, "src/a file.ts"), "export {};\n");
    process.env.CONTEXT7_API_KEY = sentinel;
    const result = await new ProcessStaticRunner("host").run(
      {
        name: "eslint",
        runner: "host",
        format: "eslint-json",
        cmd: 'bun -e "if (process.env.CONTEXT7_API_KEY) process.exit(41); console.log("[]")" {files}',
      },
      input(dir),
    );
    expect(result.status).toBe("ok");
    expect(process.env.CONTEXT7_API_KEY).toBe(sentinel);
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, "CONTEXT7_API_KEY");
    else process.env.CONTEXT7_API_KEY = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("ci annotations and artifacts use provider boundary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-static-"));
  try {
    const vcs = fakeVcs({
      annotations: [
        {
          path: join(dir, "a.ts"),
          start_line: 3,
          end_line: undefined,
          annotation_level: "warning",
          message: "lint",
        },
      ],
    });
    const ok = await new CiStaticRunner(vcs).run(
      { name: "biome", runner: "ci", source: "annotations", check: "lint" },
      { ...input(dir), mode: "pr" },
    );
    expect(ok.findings[0]).toMatchObject({ file: "a.ts", severity: "medium" });
    const artifact = await new CiStaticRunner(fakeVcs({ artifact: "missing" })).run(
      { name: "rubocop", runner: "ci", source: "artifact", format: "rubocop-json" },
      { ...input(dir), mode: "pr" },
    );
    expect(artifact.status).toBe("skipped");
    const failed = await new CiStaticRunner(
      fakeVcs({
        annotationStatus: "failed",
        annotations: [
          {
            path: join(dir, "a.ts"),
            start_line: 3,
            end_line: undefined,
            annotation_level: "warning",
            message: "lint",
          },
        ],
      }),
    ).run(
      { name: "biome", runner: "ci", source: "annotations", check: "lint" },
      { ...input(dir), mode: "pr" },
    );
    expect(failed).toMatchObject({ status: "failed", detail: "check run failed or incomplete" });
    expect(failed.findings).toHaveLength(1);
    const failedEmpty = await new CiStaticRunner(fakeVcs({ annotationStatus: "failed" })).run(
      { name: "biome", runner: "ci", source: "annotations", check: "lint" },
      { ...input(dir), mode: "pr" },
    );
    expect(failedEmpty).toMatchObject({ status: "failed", findings: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ci annotation missing check stays terminal skipped at runner boundary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-static-"));
  try {
    const result = await new CiStaticRunner(fakeVcs({})).run(
      { name: "biome", runner: "ci", source: "annotations", check: "lint" },
      { ...input(dir), mode: "pr" },
    );
    expect(result).toMatchObject({ status: "skipped", detail: "no matching check run" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("biome parser keeps safe leading dash path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-static-"));
  try {
    await writeFile(
      join(dir, "--flag.ts"),
      JSON.stringify({
        diagnostics: [
          {
            category: "lint/a",
            severity: "error",
            description: "bad",
            location: { path: join(dir, "--flag.ts"), span: { startLine: 1, endLine: 1 } },
          },
        ],
      }),
    );
    const result = await new ProcessStaticRunner("host").run(
      {
        name: "biome",
        runner: "host",
        format: "biome-json",
        cmd: 'bun -e "console.log(await Bun.file(process.argv.at(-1)).text())" {files}',
      },
      { ...input(dir), changed_files: ["--flag.ts"] },
    );
    expect(result.findings[0]?.file).toBe("--flag.ts");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GhVcsProvider fetches check-run annotations by check name and sha", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gh-"));
  const bin = join(dir, "gh");
  const log = join(dir, "argv.log");
  try {
    await writeFile(bin, fakeGhScript(log));
    await chmod(bin, 0o755);
    const provider = new GhVcsProvider(bin);
    const got = await provider.checkRunAnnotations("owner/repo", sha, "lint");
    expect(got.status).toBe("ok");
    expect(got.annotations).toHaveLength(2);
    expect(await provider.checkRunAnnotations("owner/repo", sha, "failed")).toMatchObject({
      status: "failed",
      annotations: [{ path: "src/failed.ts" }],
    });
    expect((await provider.checkRunAnnotations("owner/repo", sha, "failed-empty")).status).toBe("failed");
    expect((await provider.checkRunAnnotations("owner/repo", sha, "empty")).status).toBe("ok");
    expect((await provider.checkRunAnnotations("owner/repo", sha, "neutral")).status).toBe("ok");
    expect((await provider.checkRunAnnotations("owner/repo", sha, "skipped")).status).toBe("ok");
    const mismatch = await provider.checkRunAnnotations("owner/repo", sha, "mismatch");
    expect(mismatch).toMatchObject({ status: "failed", annotations: [{ path: "src/mismatch.ts" }] });
    expect((await provider.checkRunAnnotations("owner/repo", sha, "queued")).status).toBe("pending");
    expect((await provider.checkRunAnnotations("owner/repo", sha, "missing")).status).toBe("missing");
    const argv = await Bun.file(log).text();
    expect(argv).toContain("check_name=lint");
    expect(argv).toContain(`repos/owner/repo/commits/${sha}/check-runs`);
    expect(argv).toContain("repos/owner/repo/check-runs/101/annotations --paginate --slurp");
    expect(argv).toContain("repos/owner/repo/check-runs/103/annotations --paginate --slurp");
    expect(argv).toContain("repos/owner/repo/check-runs/105/annotations --paginate --slurp");
    expect(argv).toContain("repos/owner/repo/check-runs/106/annotations --paginate --slurp");
    expect(argv).toContain("repos/owner/repo/check-runs/107/annotations --paginate --slurp");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function fakeGhScript(log: string): string {
  return `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");
const joined = args.join(" ");
if (joined.includes("check-runs/101/annotations")) console.log(JSON.stringify([[{ path: "src/a.ts", start_line: 4, annotation_level: "warning", message: "lint" }]]));
else if (joined.includes("check-runs/103/annotations")) console.log(JSON.stringify([[{ path: "src/b.ts", start_line: 5, annotation_level: "warning", message: "lint" }]]));
else if (joined.includes("check-runs/104/annotations")) console.log(JSON.stringify([[{ path: "src/mismatch.ts", start_line: 6, annotation_level: "warning", message: "lint" }]]));
else if (joined.includes("check-runs/105/annotations")) console.log(JSON.stringify([[{ path: "src/failed.ts", start_line: 7, annotation_level: "failure", message: "failed lint" }]]));
else if (joined.includes("check-runs/106/annotations") || joined.includes("check-runs/107/annotations") || joined.includes("check-runs/108/annotations") || joined.includes("check-runs/109/annotations")) console.log("[]");
else if (joined.includes("check_name=queued")) console.log(JSON.stringify({ check_runs: [{ id: 102, name: "queued", status: "queued", annotations_count: 0 }] }));
else if (joined.includes("check_name=failed-empty")) console.log(JSON.stringify({ check_runs: [{ id: 107, name: "failed-empty", status: "completed", conclusion: "failure", annotations_count: 0 }] }));
else if (joined.includes("check_name=failed")) console.log(JSON.stringify({ check_runs: [{ id: 105, name: "failed", status: "completed", conclusion: "failure", annotations_count: 1 }] }));
else if (joined.includes("check_name=empty")) console.log(JSON.stringify({ check_runs: [{ id: 106, name: "empty", status: "completed", conclusion: "success", annotations_count: 0 }] }));
else if (joined.includes("check_name=neutral")) console.log(JSON.stringify({ check_runs: [{ id: 108, name: "neutral", status: "completed", conclusion: "neutral", annotations_count: 0 }] }));
else if (joined.includes("check_name=skipped")) console.log(JSON.stringify({ check_runs: [{ id: 109, name: "skipped", status: "completed", conclusion: "skipped", annotations_count: 0 }] }));
else if (joined.includes("check_name=mismatch")) console.log(JSON.stringify({ check_runs: [{ id: 104, name: "mismatch", status: "completed", conclusion: "success", annotations_count: 2 }] }));
else if (joined.includes("check_name=missing")) console.log(JSON.stringify({ check_runs: [] }));
else console.log(JSON.stringify({ check_runs: [{ id: 101, name: "lint", status: "completed", conclusion: "success", annotations_count: 1 }, { id: 103, name: "lint", status: "completed", conclusion: "success", annotations_count: 1 }] }));
`;
}

function fakeVcs(opts: {
  annotations?: CheckRunAnnotation[];
  annotationStatus?: "ok" | "pending" | "missing" | "failed";
  artifact?: "ok" | "pending" | "missing";
}): VcsProvider {
  return {
    name: "fake",
    async checkRunAnnotations() {
      return {
        status: opts.annotationStatus ?? (opts.annotations ? "ok" : "missing"),
        annotations: opts.annotations ?? [],
      };
    },
    async downloadArtifact(_repo, _sha, _name, dest) {
      if (opts.artifact === "ok") await writeFile(join(dest, "a.json"), "[]");
      return opts.artifact ?? "pending";
    },
    prInfo: async () => {
      throw new Error("unused");
    },
    prDiff: async () => "",
    listOpenPrs: async () => [],
    checkoutWorktree: async () => {},
    postReview: async () => ({ commentIds: {}, summaryId: "1" }),
    currentUser: async () => "u",
    listThreads: async () => ({ status: "ok" as const, threads: [], notes: [] }),
    reply: async () => {},
    resolveThread: async () => {},
    check: async () => ({ ok: true, detail: "ok" }),
  };
}

test("ci runner uses explicit owner/name slug", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-static-slug-"));
  try {
    const seen: string[] = [];
    const vcs = fakeVcs({ annotations: [] });
    vcs.checkRunAnnotations = async (repo) => {
      seen.push(repo);
      if (repo !== "owner/name") throw new Error("wrong repo");
      return { status: "ok", annotations: [] };
    };
    const result = await new CiStaticRunner(vcs, "owner/name").run(
      { name: "eslint", runner: "ci", source: "annotations", check: "lint" },
      { ...input(dir), mode: "pr", repo: dir },
    );
    expect(result.status).toBe("ok");
    expect(seen).toEqual(["owner/name"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ci runner rejects absolute repo when no explicit slug", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-static-slug-"));
  try {
    const result = await new CiStaticRunner(fakeVcs({ annotations: [] })).run(
      { name: "eslint", runner: "ci", source: "annotations", check: "lint" },
      { ...input(dir), mode: "pr", repo: dir },
    );
    expect(result).toMatchObject({ status: "failed", detail: "invalid ci repo slug" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("coordinator orders built-ins, preserves injection, and projects safe coverage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-static-builtins-"));
  try {
    await mkdir(join(dir, "src"));
    await writeFile(join(dir, "bad.json"), "{");
    await writeFile(join(dir, "src", "a.ts"), "export {};\n");
    let network = 0;
    const results = await runStaticStage(
      [{ name: "custom", runner: "host", cmd: "echo", format: "eslint-json" }],
      { ...input(dir), changed_files: ["bad.json", "src/a.ts"] },
      () => ({
        kind: "host",
        run: async () => ({ tool: "custom", status: "ok", detail: "untrusted stderr", findings: [] }),
      }),
      {
        osvTransport: async () => {
          network++;
          return new Response("{}");
        },
      },
    );
    expect(results.slice(0, 3).map((result) => result.tool)).toEqual(["config-syntax", "secrets", "osv"]);
    expect(results.slice(-3).map((result) => result.tool)).toEqual(["tsc", "biome", "custom"]);
    expect(network).toBe(0);
    expect(results.slice(0, 5).every((result) => result.builtin)).toBe(true);
    expect(hasFailedBuiltin(results)).toBe(false);
    expect(projectStaticChecks(results).find((result) => result.tool === "custom")?.detail).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("empty static scope runs CI checks without synthetic builtins", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-static-resync-"));
  try {
    const results = await runStaticStage(
      [{ name: "ci", runner: "ci", source: "annotations", check: "lint" }],
      { ...input(dir), mode: "pr", changed_files: [] },
      () => ({ kind: "ci", run: async (tool) => ({ tool: tool.name, status: "ok", findings: [] }) }),
    );
    expect(results).toEqual([{ tool: "ci", status: "ok", findings: [] }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("coordinator keeps configured input filtered while built-ins inspect supplied raw input", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-static-input-"));
  try {
    await mkdir(join(dir, "src"));
    await writeFile(join(dir, "src", "a.ts"), "export {};\n");
    await writeFile(
      join(dir, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { name: "x" },
          "node_modules/left-pad": {
            name: "left-pad",
            version: "1.3.0",
            resolved: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
          },
        },
      }),
    );
    const seen: string[][] = [];
    let network = 0;
    const results = await runStaticStage(
      [{ name: "custom", runner: "host", cmd: "echo", format: "eslint-json" }],
      { ...input(dir), changed_files: ["src/a.ts"] },
      () => ({
        kind: "host",
        run: async (_tool, configuredInput) => {
          seen.push(configuredInput.changed_files);
          return { tool: "custom", status: "ok", findings: [] };
        },
      }),
      {
        checks: { osvPackages: ["left-pad"] },
        builtinInput: {
          ...input(dir),
          changed_files: ["package-lock.json"],
          hunks: [
            {
              file: "package-lock.json",
              text: `+ghp_${"abcdefghijklmnopqrstuvwxyz0123456789"}`,
              new_start: 1,
              new_lines: 1,
              added_lines: [1],
            },
          ],
        },
        osvTransport: async (url) => {
          network++;
          return String(url).endsWith("querybatch")
            ? new Response(JSON.stringify({ results: [{ vulns: [] }] }))
            : new Response("{}");
        },
      },
    );
    expect(seen).toEqual([["src/a.ts"]]);
    expect(network).toBe(1);
    expect(results.find((result) => result.tool === "osv")?.status).toBe("ok");
    expect(results.find((result) => result.tool === "secrets")?.findings).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("static projection bounds rows and reserves omission row", () => {
  const results = Array.from({ length: 101 }, (_, index) => ({
    tool: `tool-${index}-${"x".repeat(100)}`,
    status: "failed" as const,
    detail: "💥".repeat(600),
    findings: [],
    builtin: true as const,
  }));
  const exactly100 = projectStaticChecks(results.slice(0, 100));
  expect(exactly100).toHaveLength(100);
  expect(exactly100.at(-1)?.tool).toBe(results[99]?.tool.slice(0, 100));
  const projection = projectStaticChecks(results);
  expect(projection).toHaveLength(100);
  expect(projection.at(-1)).toMatchObject({
    tool: "static-checks",
    status: "failed",
    detail: "2 rows omitted",
  });
  expect(new TextEncoder().encode(JSON.stringify(projection)).byteLength).toBeLessThanOrEqual(64 * 1024);
});
