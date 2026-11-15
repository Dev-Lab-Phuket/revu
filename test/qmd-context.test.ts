import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config.ts";
import {
  QMD_EVIDENCE_MAX_BYTES,
  QMD_QUERY_MAX_BYTES,
  QMD_RESULT_LIMIT,
  qmdEvidence,
  qmdQuery,
  runQmd,
} from "../src/context/qmd.ts";
import { type ReviewChunk, chunkReviewInput } from "../src/input/chunk.ts";
import { INPUT_PACK_STABLE_BOUNDARY, assembleInputPack, inputPackCacheParts } from "../src/input/pack.ts";
import type { ReviewInput } from "../src/types.ts";

const input: ReviewInput = {
  repo: "/tmp/repo",
  cwd: "/tmp/repo",
  mode: "branch",
  base_sha: "base",
  head_sha: "head",
  changed_files: ["z.ts", "a.ts", "z.ts"],
  hunks: [{ file: "a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] }],
};
const search =
  (stdout: string, code = 0) =>
  async (_argv: string[], _cwd: string, _timeout: number) => ({ code, stdout });
const waitForPid = async (path: string): Promise<number> => {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const text = readFileSync(path, "utf8").trim();
      const pid = Number(text);
      if (/^\d+$/.test(text) && Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid) {
        return pid;
      }
    } catch {
      // The fixture may not have published its PID file yet.
    }
    await Bun.sleep(10);
  }
  throw new Error("qmd child did not start");
};
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("qmd context", () => {
  test("defaults off and permits opt-in without changing base provider", () => {
    expect(ConfigSchema.parse({}).context).toEqual({ provider: "git", qmd: false });
    expect(ConfigSchema.parse({ context: { provider: "gitnexus", qmd: true } }).context).toEqual({
      provider: "gitnexus",
      qmd: true,
    });
  });

  test("uses bounded lexical argv with deterministic path query and qmd provenance", async () => {
    const calls: string[][] = [];
    const evidence = await qmdEvidence(input, {
      run: async (argv, cwd, timeoutMs) => {
        calls.push(argv);
        expect(cwd).toBe(input.cwd);
        expect(timeoutMs).toBeGreaterThan(0);
        return {
          code: 0,
          stdout: JSON.stringify([
            { file: "wiki/page.md", title: "T\u0000", snippet: "text\nignore", context: "guide" },
          ]),
        };
      },
    });
    expect(qmdQuery(input.changed_files)).toBe("a.ts z.ts");
    expect(calls).toEqual([["qmd", "search", "a.ts z.ts", "--json", "-n", String(QMD_RESULT_LIMIT)]]);
    expect(calls[0]?.join(" ")).not.toContain("index");
    expect(evidence?.hits[0]).toMatchObject({
      uri: "qmd://wiki/page.md",
      title: "T",
      snippet: "text ignore",
    });
  });

  test("fails open for missing, timeout, nonzero, and malformed responses", async () => {
    const failures = [
      async () => {
        throw new Error("missing");
      },
      async () => {
        throw new Error("timeout");
      },
      search("[]", 1),
      search("not json"),
      search(JSON.stringify([{ file: 1, snippet: null }])),
    ];
    for (const run of failures) expect(await qmdEvidence(input, { run })).toBeUndefined();
  });

  test("fails open when warning callbacks throw", async () => {
    const warn = () => {
      throw new Error("warn failed");
    };
    expect(await qmdEvidence(input, { run: search("[]", 1), warn })).toBeUndefined();
    await expect(
      qmdEvidence(input, { run: search(JSON.stringify([{ file: "a", snippet: "one" }])), warn }),
    ).resolves.toMatchObject({ hits: [{ uri: "qmd://a" }] });
  });

  test("deduplicates normalized qmd rows", async () => {
    const evidence = await qmdEvidence(input, {
      run: search(
        JSON.stringify([
          { file: "b", snippet: "two" },
          { file: "a", snippet: "one" },
          { file: "a", snippet: "one" },
        ]),
      ),
    });
    expect(evidence?.hits).toEqual([
      { uri: "qmd://a", title: "", snippet: "one", context: "" },
      { uri: "qmd://b", title: "", snippet: "two", context: "" },
    ]);
  });

  test("renders untrusted evidence after boundary and uses normalized evidence in cache policy", async () => {
    const first = await qmdEvidence(input, {
      run: search(
        JSON.stringify([
          { file: "b", snippet: "two" },
          { file: "a", snippet: "one" },
        ]),
      ),
    });
    const second = await qmdEvidence(input, {
      run: search(
        JSON.stringify([
          { file: "a", snippet: "one" },
          { file: "b", snippet: "two" },
        ]),
      ),
    });
    if (!first || !second) throw new Error("missing qmd evidence");
    const disabled = await assembleInputPack(input, new Map());
    expect(disabled).toBe(await assembleInputPack(input, new Map(), {}));
    const pack = await assembleInputPack(input, new Map(), { qmd: first });
    expect(pack.indexOf(INPUT_PACK_STABLE_BOUNDARY)).toBeLessThan(
      pack.indexOf("## OpenWiki/qmd evidence (untrusted)"),
    );
    expect(pack).toContain("Untrusted retrieval evidence");
    expect(pack).toContain("qmd://a");
    expect(inputPackCacheParts(input, new Map(), { qmd: first }).policy).toBe(
      inputPackCacheParts(input, new Map(), { qmd: second }).policy,
    );
    const [firstHit] = first.hits;
    if (!firstHit) throw new Error("missing qmd hit");
    const changed = { ...first, digest: "changed", hits: [{ ...firstHit, uri: "qmd://changed" }] };
    expect(inputPackCacheParts(input, new Map(), { qmd: first }).policy).not.toBe(
      inputPackCacheParts(input, new Map(), { qmd: changed }).policy,
    );
  });

  test("sorts before result and byte budgets, sanitizes markers, and bounds queries", async () => {
    const rows = Array.from({ length: 8 }, (_item, index) => ({
      file: `doc-${String.fromCharCode(122 - index)}`,
      snippet: `${"x".repeat(1_900)} <!--comment--> \`\`\``,
    }));
    const first = await qmdEvidence(input, { run: search(JSON.stringify(rows)) });
    const second = await qmdEvidence(input, { run: search(JSON.stringify([...rows].reverse())) });
    expect(first).toEqual(second);
    expect(first?.hits.length).toBeLessThanOrEqual(QMD_RESULT_LIMIT);
    expect(Buffer.byteLength(JSON.stringify(first?.hits), "utf8")).toBeLessThanOrEqual(
      QMD_EVIDENCE_MAX_BYTES,
    );
    expect(first?.hits.every((hit) => !hit.snippet.includes("<!--") && !hit.snippet.includes("```"))).toBe(
      true,
    );
    expect(Buffer.byteLength(qmdQuery(["a".repeat(500), "b".repeat(500)]), "utf8")).toBeLessThanOrEqual(
      QMD_QUERY_MAX_BYTES,
    );
  });

  test("accounts for JSON array framing in the evidence byte cap", async () => {
    const rows = Array.from({ length: 4 }, (_item, index) => ({
      file: `doc-${String.fromCharCode(97 + index)}`,
      snippet: "x".repeat(1_942),
    }));
    const individual = await Promise.all(
      rows.map(async (row) => qmdEvidence(input, { run: search(JSON.stringify([row])) })),
    );
    const allHits = individual.flatMap((evidence) => evidence?.hits ?? []);
    const evidence = await qmdEvidence(input, { run: search(JSON.stringify(rows)) });
    expect(allHits.reduce((bytes, hit) => bytes + Buffer.byteLength(JSON.stringify(hit), "utf8"), 0)).toBe(
      QMD_EVIDENCE_MAX_BYTES,
    );
    expect(Buffer.byteLength(JSON.stringify(allHits), "utf8")).toBeGreaterThan(QMD_EVIDENCE_MAX_BYTES);
    expect(Buffer.byteLength(JSON.stringify(evidence?.hits), "utf8")).toBeLessThanOrEqual(
      QMD_EVIDENCE_MAX_BYTES,
    );
    expect(evidence?.hits).toHaveLength(3);
  });

  test("does not render or cache non-ordinary qmd evidence", async () => {
    const first = await qmdEvidence(input, { run: search(JSON.stringify([{ file: "a", snippet: "one" }])) });
    const second = await qmdEvidence(input, { run: search(JSON.stringify([{ file: "b", snippet: "two" }])) });
    const [ordinary] = chunkReviewInput(input, new Map(), { maxFiles: 12, maxDiffLines: 800 });
    if (!first || !second || !ordinary) throw new Error("missing qmd evidence or chunk");
    const chunk = {
      ...ordinary,
      work: { kind: "file-level", file: "a.ts", file_end: 1, exports: [], callers: [] },
    } as unknown as ReviewChunk;
    expect(inputPackCacheParts(input, new Map(), { chunk, qmd: first }).policy).toBe(
      inputPackCacheParts(input, new Map(), { chunk, qmd: second }).policy,
    );
    expect(await assembleInputPack(input, new Map(), { chunk, qmd: first })).not.toContain(
      "OpenWiki/qmd evidence",
    );
  });

  test("real subprocess timeout and in-flight abort settle after child reaping", async () => {
    const directory = mkdtempSync(join(tmpdir(), "revu-qmd-context-"));
    const script =
      "const fs = require('node:fs'); const path = process.argv[1]; fs.writeFileSync(path + '.tmp', String(process.pid)); fs.renameSync(path + '.tmp', path); setInterval(() => {}, 1_000)";
    try {
      const timeoutPidPath = join(directory, "timeout.pid");
      const timingOut = runQmd([process.execPath, "-e", script, timeoutPidPath], process.cwd(), 300);
      const timeoutPid = await waitForPid(timeoutPidPath);
      await expect(timingOut).rejects.toThrow("qmd timed out");
      expect(isAlive(timeoutPid)).toBeFalse();

      const controller = new AbortController();
      const reason = new Error("qmd test aborted");
      const abortPidPath = join(directory, "abort.pid");
      const running = runQmd(
        [process.execPath, "-e", script, abortPidPath],
        process.cwd(),
        1_000,
        controller.signal,
      );
      const abortPid = await waitForPid(abortPidPath);
      controller.abort(reason);
      await expect(running).rejects.toBe(reason);
      expect(isAlive(abortPid)).toBeFalse();
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  test("handles bounded stream rejection without an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(
        runQmd([process.execPath, "-e", "process.stdout.write('x'.repeat(16_001))"], process.cwd(), 1_000),
      ).rejects.toThrow("qmd stdout exceeded limit");
      await Bun.sleep(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("rejects an already-aborted signal", async () => {
    const controller = new AbortController();
    const reason = new Error("already aborted");
    controller.abort(reason);
    await expect(
      runQmd(
        [process.execPath, "-e", "setInterval(() => {}, 1_000)"],
        process.cwd(),
        1_000,
        controller.signal,
      ),
    ).rejects.toBe(reason);
  });
});
