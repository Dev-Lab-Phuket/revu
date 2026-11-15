/** Owner-invoked, non-model measurement; never imported by the test suite. */
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { freemem, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { prepareGitNexusSnapshot, snapshotEnvironment } from "../src/context/gitnexus-snapshot.ts";
import { runSnapshotProcess } from "../src/context/gitnexus-snapshot-process.ts";

const root = await realpath(await mkdtemp(join(tmpdir(), "snapshot-measure-")));
const source = join(root, "source");
const env = snapshotEnvironment(root);
const [sourceRepo, base, head, tree, ...changedFiles] = process.argv.slice(2);
if (!sourceRepo || !base || !head || !tree) throw Error("expected source/base/head/tree");
const git = async (args: string[], cwd = root) => {
  const result = await runSnapshotProcess({
    argv: ["/usr/bin/git", "--no-optional-locks", ...args],
    cwd,
    env,
    deadlineAt: Date.now() + 120000,
    maxOutputBytes: 2 * 1024 * 1024,
  });
  if (result.exitCode) throw Error("fixture git failed");
  return result.stdout.trim();
};
const reports: unknown[] = [];
try {
  await git([
    "-c",
    "protocol.file.allow=always",
    "clone",
    "--local",
    "--no-hardlinks",
    "--no-checkout",
    "--template=",
    sourceRepo,
    source,
  ]);
  await git(["checkout", "--detach", head], source);
  if ((await git(["rev-parse", "HEAD^{tree}"], source)) !== tree) throw Error("fixture tree mismatch");
  for (let trial = 0; trial < 3; trial++) {
    const started = performance.now();
    let previousEnd = started;
    let graph = "";
    const commands: unknown[] = [];
    const resources = { load: loadavg(), freeBytes: freemem() };
    let leafCount = 0;
    let blobBytes = 0;
    let analyzerOutputBytes = 0;
    let diagnostics: unknown;
    const preparationWarnings: string[] = [];
    const result = await prepareGitNexusSnapshot(
      {
        repo: source,
        cwd: source,
        mode: "pr",
        base_sha: base,
        head_sha: head,
        changed_files: changedFiles.length ? changedFiles : ["src/math.js"],
        hunks: [],
      },
      {
        onCleanupWarning: (note) => preparationWarnings.push(note),
        onDiagnostics: (value) => {
          diagnostics = value;
        },
        process: async (command) => {
          const begin = performance.now();
          const analysis = command.argv.includes("analyze");
          if (analysis) graph = command.cwd;
          const label = analysis
            ? "analysis"
            : command.argv.includes("clone")
              ? "clone"
              : ["checkout-index", "read-tree", "update-index", "update-ref"].some((step) =>
                    command.argv.includes(step),
                  )
                ? "checkout"
                : command.argv.includes("diff-files")
                  ? "validation_git_end"
                  : command.argv.includes("ls-tree")
                    ? "leaves"
                    : command.argv.includes("write-tree")
                      ? "index_tree"
                      : "provenance_git";
          let code = "ok";
          try {
            const response = await runSnapshotProcess({
              ...command,
              onOutputBytes: (bytes) => {
                if (analysis) analyzerOutputBytes = bytes;
                command.onOutputBytes?.(bytes);
              },
            });
            if (label === "leaves")
              for (const leaf of response.stdout.split("\0")) {
                if (!leaf) continue;
                leafCount++;
                blobBytes += Number(leaf.match(/blob [a-f0-9]+ +([0-9]+)\t/)?.[1] ?? 0);
              }
            if (response.exitCode) code = "nonzero";
            return response;
          } catch (error) {
            code = error instanceof Error && error.message.includes("deadline") ? "timeout" : "failed";
            throw error;
          } finally {
            const end = performance.now();
            commands.push({
              phase: label,
              gapMs: Math.round(begin - previousEnd),
              elapsedMs: Math.round(end - begin),
              code,
            });
            previousEnd = end;
          }
        },
      },
    );
    const preparationMs = Math.round(performance.now() - started);
    const disposal = result.status === "ready" ? await result.binding.dispose() : [];
    const privateRecord = {
      trial,
      base,
      head,
      tree,
      fixtureSource: "caller-supplied read-only local repository; revisions supplied as arguments",
      cache: "fresh snapshot HOME/XDG/storage/registry; OS page cache not flushed",
      resources,
      commands,
      leafCount,
      blobBytes,
      analyzerOutputBytes,
      preparationMs,
      finalGapMs: Math.round(performance.now() - previousEnd),
      availability: result.status,
      failure: result.status === "unavailable" ? result : undefined,
      disposal,
      preparationWarnings,
      graph,
    };
    await writeFile(join(root, `trial-${trial}.json`), JSON.stringify(privateRecord, null, 2), {
      mode: 0o600,
    });
    reports.push({
      trial,
      preparationMs,
      availability: result.status,
      diagnostics,
      commands,
      leafCount,
      blobBytes,
      analyzerOutputBytes,
      cleanupWarnings: preparationWarnings.length + disposal.length,
    });
  }
  await writeFile(join(root, "provenance.json"), JSON.stringify({ base, head, tree, reports }), {
    mode: 0o600,
  });
  console.log(JSON.stringify({ reports, privateRecordRetained: true }));
} finally {
  await rm(source, { recursive: true, force: true });
}
