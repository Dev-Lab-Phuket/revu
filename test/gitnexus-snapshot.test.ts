import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GitNexusContextProvider } from "../src/context/gitnexus.ts";
import {
  type GitNexusGraphBinding,
  type SnapshotOptions,
  prepareGitNexusSnapshot,
  snapshotEnvironment,
  snapshotOutputCollision,
} from "../src/context/gitnexus-snapshot.ts";
import {
  SnapshotCleanupError,
  type SnapshotCommand,
  type SnapshotProcess,
  runSnapshotProcess,
} from "../src/context/gitnexus-snapshot-process.ts";
import type { SnapshotSession } from "../src/context/gitnexus-snapshot-session.ts";
import { inputPackCacheParts } from "../src/input/pack.ts";
import { BudgetMeter } from "../src/tools/budget.ts";
import { EvidenceRecorder } from "../src/tools/evidence.ts";
import { gitnexusContext, gitnexusImpact } from "../src/tools/gitnexus.ts";
import type { ReviewInput } from "../src/types.ts";

const roots: string[] = [];
const bindings: GitNexusGraphBinding[] = [];
afterEach(async () => {
  for (const binding of bindings.splice(0)) await binding.dispose();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    env: {
      ...Bun.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code) throw new Error(err);
  return out.trim();
}
async function fixture(extra?: (repo: string) => Promise<void>): Promise<SnapshotOptions> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "revu-snapshot-test-")));
  roots.push(root);
  const repo = join(root, "primary");
  await mkdir(repo);
  await git(repo, "init", "-q");
  await writeFile(join(repo, "math.ts"), "export const add = (a: number) => a + 1;\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-qm", "base");
  const base = await git(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "math.ts"), "export const add = (a: number) => a + 2;\n");
  await extra?.(repo);
  await git(repo, "add", ".");
  await git(repo, "commit", "-qm", "head");
  const head = await git(repo, "rev-parse", "HEAD");
  const tree = await git(repo, "rev-parse", "HEAD^{tree}");
  const sourceRoot = join(root, "reviewer");
  await git(repo, "worktree", "add", "--detach", sourceRoot, head);
  await git(repo, "checkout", "--detach", base);
  return {
    repo,
    sourceRoot,
    base,
    head,
    tree,
    analyzer: { node: process.execPath, cli: "/host-trusted/fake-cli.js", compatibility: "fixture-v1" },
  };
}
function fakeAnalyzer(
  options: SnapshotOptions,
  mutate?: (command: SnapshotCommand) => Promise<void>,
): SnapshotProcess {
  return async (command) => {
    if (command.argv.includes("analyze")) {
      expect(command.argv.slice(-6)).toEqual([
        "--index-only",
        "--skip-fts",
        "--workers",
        "1",
        "--max-file-size",
        "512",
      ]);
      const storage = String(command.env.GITNEXUS_STORAGE_PATH);
      await mkdir(storage, { recursive: true });
      await writeFile(
        join(storage, "gitnexus.json"),
        JSON.stringify({
          lastCommit: options.head,
          schemaFingerprint: "fixture-schema",
          runnerIdentity: {
            schemaVersion: 4,
            cliVersion: "1.6.12",
            runtime: {
              executablePath: options.analyzer?.node,
              version: "v26.fixture",
              platform: process.platform,
              architecture: process.arch,
            },
            build: { digest: "fixture-build" },
            dependencyRuntime: { digest: "fixture-deps" },
          },
          fileHashes: { "math.ts": "fixture-hash" },
        }),
      );
      await writeFile(
        join(String(command.env.GITNEXUS_HOME), "registry.json"),
        JSON.stringify([{ name: "graph", path: command.cwd }]),
      );
      await mutate?.(command);
      return { stdout: "indexed", stderr: "", exitCode: 0 };
    }
    return runSnapshotProcess(command);
  };
}
function input(options: SnapshotOptions): ReviewInput {
  return {
    repo: options.repo,
    cwd: options.sourceRoot,
    mode: "pr",
    base_sha: options.base,
    head_sha: options.head,
    changed_files: ["math.ts"],
    hunks: [],
  };
}
const queryOptions = { timeoutMs: 2000, maxOutputBytes: 8192 };
async function prepare(
  options: SnapshotOptions,
  mutate?: (command: SnapshotCommand) => Promise<void>,
  session?: SnapshotSession,
) {
  const result = await prepareGitNexusSnapshot(input(options), {
    ...(options.analyzer ? { analyzer: options.analyzer } : {}),
    process: fakeAnalyzer(options, mutate),
    ...(session ? { session } : {}),
  });
  if (result.status === "ready") bindings.push(result.binding);
  return result;
}
function detail(result: Awaited<ReturnType<typeof prepareGitNexusSnapshot>>) {
  return result.status === "unavailable" ? result.detail : result.status;
}
function ready(result: Awaited<ReturnType<typeof prepareGitNexusSnapshot>>) {
  expect(result.status).toBe("ready");
  if (result.status !== "ready") throw new Error(detail(result));
  return result.binding;
}
function fakeSession(
  options: SnapshotOptions,
  observe?: (name: string, args: Record<string, unknown>, graph: string) => void,
): SnapshotSession {
  return async (launch, _limits, work) =>
    work(
      async (name, args) => {
        observe?.(name, args, launch.repo);
        if (name === "list_repos") return [{ path: launch.repo, lastCommit: options.head }];
        return { name, args };
      },
      () => 1000,
    );
}

describe("private GitNexus snapshot contract", () => {
  test("exact-head identity, launcher allowance and private session routing", async () => {
    const options = await fixture(async (repo) => {
      await mkdir(join(repo, ".gitnexus"));
      await writeFile(join(repo, ".gitnexus/run.cjs"), 'throw Error("never execute")');
    });
    const calls: Record<string, unknown>[] = [];
    const binding = ready(
      await prepare(
        options,
        undefined,
        fakeSession(options, (name, args, graph) => {
          if (name !== "list_repos") {
            expect(args.repo).toBe(graph);
            calls.push(args);
          }
        }),
      ),
    );
    expect(binding.identity.headSha).toBe(options.head);
    if (!options.tree) throw new Error("fixture tree missing");
    expect(binding.identity.treeOid).toBe(options.tree);
    expect(binding.identity.sourceRepo).toBe(options.repo);
    expect(binding.isUsable()).toBe(true);
    await binding.withSession(async (call) => {
      await call("detect_changes", {});
      await call("impact", { target: "add", direction: "upstream" });
    }, queryOptions);
    expect(calls[0]?.base_ref).toBe(options.base);
    expect(calls[0]?.scope).toBe("compare");
    expect(await git(options.repo, "rev-parse", "HEAD")).toBe(options.base);
    expect(await binding.dispose()).toEqual([]);
    expect(binding.isUsable()).toBe(false);
    expect("launch" in binding).toBe(false);
    expect("invalidate" in binding).toBe(false);
  });
  test("risk enrichment preserves measured entries and skips the session deadline margin", async () => {
    const options = await fixture();
    const impacts: string[] = [];
    let remaining = 60_000;
    const session: SnapshotSession = async (launch, _limits, work) =>
      work(
        async (name, args) => {
          if (name === "list_repos") return [{ path: launch.repo, lastCommit: options.head }];
          if (name === "detect_changes")
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    changed_symbols: ["a", "b", "c"].map((uid, index) => ({
                      uid,
                      file: "math.ts",
                      name: uid,
                      kind: "function",
                      line: index + 1,
                    })),
                  }),
                },
              ],
            };
          impacts.push(String(args.target_uid));
          remaining = 4_999;
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  target: { id: args.target_uid },
                  risk: "LOW",
                  epistemic: "exact",
                  summary: { direct: 1 },
                  byDepthCounts: { 1: 1 },
                  affected_processes: [],
                  byDepth: { 1: [{ filePath: "math.ts", line: 1, excerpt: "1: a()" }] },
                }),
              },
            ],
          };
        },
        () => remaining,
      );
    const result = await prepare(options, undefined, session);
    ready(result);
    const provider = new GitNexusContextProvider({ prSnapshot: result });
    const review = input(options);
    const risk = await provider.riskReport(review);
    expect(risk.status).toBe("partial");
    expect(impacts).toEqual(["a"]);
    expect(risk.entries.map((entry) => entry.fan_in)).toEqual([1, -1, -1]);
    expect(risk.summary).toBe("3 changed symbols");
    expect(risk.notes).toContain("GitNexus impact: attempted=1 completed=1 degraded=2");
    expect(risk.notes).toContain("GitNexus impact: skipped=2 (session deadline)");
    const evidence = await provider.callerEvidence(review, ["math.ts"], {
      maxSymbols: 12,
      maxSitesPerSymbol: 3,
      maxBytes: 1024,
    });
    expect(evidence.symbols.map((symbol) => symbol.note)).toEqual([
      undefined,
      "impact skipped: session deadline",
      "impact skipped: session deadline",
      "declaration location unavailable",
    ]);
    expect(evidence.status).toBe("partial");
    // With no declaration hunks, retain git's unknown file-level fallback as well.
    expect(evidence.symbols.map((symbol) => symbol.symbol)).toEqual(["a", "b", "c", "math"]);
    expect(evidence.symbols.every((symbol) => symbol.truncated)).toBe(true);
    expect(evidence.symbols.slice(1).every((symbol) => symbol.missing)).toBe(true);
  });
  test("empty/outside/local input is not applicable without subprocesses", async () => {
    const options = await fixture();
    for (const review of [
      { ...input(options), changed_files: [] },
      { ...input(options), changed_files: [".gitignore", "README.md"] },
      { ...input(options), mode: "branch" as const },
    ])
      expect(
        (
          await prepareGitNexusSnapshot(review, {
            process: async () => {
              throw Error("must not run");
            },
          })
        ).status,
      ).toBe("not-applicable");
  });
  test("coverage eligibility is not ingestion evidence", async () => {
    const options = await fixture();
    const result = await prepareGitNexusSnapshot(
      { ...input(options), changed_files: [".hidden.ts", "math.ts", ".gitignore"] },
      { ...(options.analyzer ? { analyzer: options.analyzer } : {}), process: fakeAnalyzer(options) },
    );
    const binding = ready(result);
    bindings.push(binding);
    expect(binding.coverage.map((path) => [path.file, path.applicability, path.eligibility])).toEqual([
      [".gitignore", "outside", "excluded"],
      [".hidden.ts", "source", "excluded"],
      ["math.ts", "source", "eligible"],
    ]);
  });
  test("environment strips runtime injection, user credentials and inherited config", () => {
    const env = snapshotEnvironment("/private/owned", {
      PATH: "/bin",
      NODE_OPTIONS: "bad",
      NODE_PATH: "bad",
      GIT_DIR: "bad",
      GIT_CONFIG_COUNT: "99",
      GITHUB_TOKEN: "[REDACTED:API key param]",
      GITNEXUS_MAX_FILE_SIZE: "99",
    });
    for (const key of ["NODE_OPTIONS", "NODE_PATH", "GIT_DIR", "GITHUB_TOKEN", "GITNEXUS_MAX_FILE_SIZE"])
      expect(env[key]).toBeUndefined();
    expect(env.GITNEXUS_LBUG_EXTENSION_INSTALL).toBe("never");
    expect(env.HOME).toBe("/private/owned/home");
  });
  test("large link trees validate index flags with constant argv and no output", async () => {
    // About 6,000 links with ~70-byte paths: ls-tree alone uses most of the 1 MiB
    // preparation output budget, so link validation must neither list paths in argv
    // nor emit per-link output.
    const options = await fixture(async (repo) => {
      const dir = join(repo, `links-${"x".repeat(40)}`);
      await mkdir(dir);
      for (let i = 0; i < 6000; i++) await symlink("../math.ts", join(dir, `link-${i}.ts`));
    });
    const lsFiles: { argv: number; output: number }[] = [];
    const binding = ready(
      await prepareGitNexusSnapshot(input(options), {
        ...(options.analyzer ? { analyzer: options.analyzer } : {}),
        process: async (command) => {
          const result = await fakeAnalyzer(options)(command);
          if (command.argv.includes("ls-files"))
            lsFiles.push({
              argv: command.argv.length,
              output: Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr),
            });
          return result;
        },
      }),
    );
    bindings.push(binding);
    expect(lsFiles.length).toBe(2);
    for (const call of lsFiles) expect(call).toEqual({ argv: 5, output: 0 });
  }, 120000);
  test("symlink trees preserve the head tree without materializing links or writing excludes", async () => {
    const paths = [
      "linked.ts",
      "star*.ts",
      "#hash.ts",
      "!bang.ts",
      "question?[x].ts",
      "trailing  ",
      "linked\n.ts",
      "linked\r.ts",
    ];
    const options = await fixture(async (repo) => {
      for (const path of paths) await symlink("math.ts", join(repo, path));
    });
    let graph = "";
    const binding = ready(
      await prepare(
        options,
        async (command) => {
          graph = command.cwd;
          expect(await readFile(join(graph, ".git/config"), "utf8")).not.toContain("symlinks = false");
          const excludes = await readFile(join(graph, ".git/info/exclude"), "utf8").catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return "";
              throw error;
            },
          );
          for (const path of paths) {
            await expect(lstat(join(graph, path))).rejects.toMatchObject({ code: "ENOENT" });
            expect(excludes).not.toContain(path);
          }
          expect(await git(graph, "write-tree")).toBe(options.tree ?? "");
          expect(await git(graph, "diff-files", "--raw")).toBe("");
        },
        fakeSession(options),
      ),
    );
    expect(binding.identity.treeOid).toBe(options.tree ?? "");
    await binding.withSession(async () => {}, queryOptions);
    expect(binding.isUsable()).toBe(true);
  });
  test("gitlink trees preserve the head tree without materializing gitlinks", async () => {
    const options = await fixture(async (repo) => {
      const head = await git(repo, "rev-parse", "HEAD");
      await mkdir(join(repo, "sub"));
      await git(repo, "update-index", "--add", "--cacheinfo", `160000,${head},sub`);
      await git(repo, "commit", "-qm", "gitlink");
    });
    const binding = ready(
      await prepare(
        options,
        async (command) => {
          await expect(lstat(join(command.cwd, "sub"))).rejects.toMatchObject({ code: "ENOENT" });
          expect(await git(command.cwd, "write-tree")).toBe(options.tree ?? "");
          expect(await git(command.cwd, "diff-files", "--raw")).toBe("");
        },
        fakeSession(options),
      ),
    );
    expect(binding.identity.treeOid).toBe(options.tree ?? "");
    await binding.withSession(async () => {}, queryOptions);
    expect(binding.isUsable()).toBe(true);
  });
  test.each([".gitignore", ".gitnexusignore"])(
    "repository negations are irrelevant to absent links: %s",
    async (ignoreFile) => {
      const options = await fixture(async (repo) => {
        await symlink("math.ts", join(repo, "linked.ts"));
        await writeFile(join(repo, ignoreFile), "!*\n");
      });
      ready(
        await prepare(options, async (command) => {
          await expect(lstat(join(command.cwd, "linked.ts"))).rejects.toMatchObject({ code: "ENOENT" });
        }),
      );
    },
  );
  test("unsupported tree entries fail preflight before analysis", async () => {
    const options = await fixture();
    const adapter = fakeAnalyzer(options);
    let analyzed = false;
    const result = await prepareGitNexusSnapshot(input(options), {
      ...(options.analyzer ? { analyzer: options.analyzer } : {}),
      process: async (command) => {
        if (command.argv.includes("ls-tree"))
          return { stdout: `100664 blob ${"a".repeat(40)} 1\tbad.ts\0`, stderr: "", exitCode: 0 };
        if (command.argv.includes("analyze")) analyzed = true;
        return adapter(command);
      },
    });
    expect(result).toMatchObject({ status: "unavailable", code: "unsupported_tree" });
    expect(analyzed).toBe(false);
  });
  test.each([
    "link file",
    "link directory",
    "link symlink",
    "link skip-worktree",
    "link masked skip-worktree",
    "link parent symlink",
    "link nested parent symlink",
    "link parent file",
    "gitlink file",
    "gitlink directory",
    "gitlink symlink",
    "gitlink skip-worktree",
    "gitlink masked skip-worktree",
    "gitlink parent symlink",
    "gitlink nested parent symlink",
    "gitlink parent file",
  ])(
    "link mutation invalidates both consumers: %s",
    async (mutation) => {
      for (const first of ["risk", "tools"]) {
        const parent = mutation.includes("parent") ? "vendor/nested" : "";
        const linkPath = parent ? `${parent}/linked.ts` : "linked.ts";
        const gitlinkPath = parent ? `${parent}/sub` : "sub";
        const options = await fixture(async (repo) => {
          await mkdir(join(repo, parent), { recursive: true });
          await symlink("math.ts", join(repo, linkPath));
          const head = await git(repo, "rev-parse", "HEAD");
          await mkdir(join(repo, gitlinkPath));
          await git(repo, "update-index", "--add", "--cacheinfo", `160000,${head},${gitlinkPath}`);
          await git(repo, "commit", "-qm", "gitlink");
        });
        let graph = "";
        let calls = 0;
        const result = await prepare(
          options,
          async (command) => {
            graph = command.cwd;
          },
          fakeSession(options, () => {
            calls++;
          }),
        );
        const binding = ready(result);
        const path = mutation.startsWith("gitlink ") ? gitlinkPath : linkPath;
        if (mutation.includes("parent")) {
          // Both directories contain only skipped entries, so neither must exist initially.
          await expect(lstat(join(graph, "vendor"))).rejects.toMatchObject({ code: "ENOENT" });
          const target = mutation.includes("nested parent") ? "vendor/nested" : "vendor";
          if (target.includes("/")) await mkdir(join(graph, "vendor"));
          if (mutation.endsWith("file")) await writeFile(join(graph, target), "not a directory");
          else {
            const external = join(dirname(options.repo), "external");
            await mkdir(external);
            await writeFile(join(external, "unrelated.ts"), "export const external = true;\n");
            await symlink(external, join(graph, target));
            await expect(lstat(join(graph, path))).rejects.toMatchObject({ code: "ENOENT" });
          }
        } else if (mutation.endsWith("symlink")) await symlink("math.ts", join(graph, path));
        else if (mutation.endsWith("directory")) await mkdir(join(graph, path));
        else if (mutation.endsWith("file")) await writeFile(join(graph, path), "evil.ts");
        else {
          await git(graph, "update-index", "--no-skip-worktree", path);
          if (mutation.includes("masked")) {
            await git(graph, "update-index", "--assume-unchanged", path);
            expect(await git(graph, "ls-files", "-v", "--", path)).toBe(`h ${path}`);
            expect(await git(graph, "diff-files", "--raw")).toBe("");
          }
        }
        const risk = async () => {
          expect(
            (await new GitNexusContextProvider({ prSnapshot: result }).riskReport(input(options))).status,
          ).toBe("unavailable");
        };
        const tools = async () => {
          const ctx = {
            root: options.sourceRoot,
            budget: new BudgetMeter(10),
            evidence: new EvidenceRecorder(),
            ignore: [],
            gitnexus: { launcher: "/must-not-run", cwd: options.sourceRoot, repo: options.repo, binding },
          };
          expect(
            await gitnexusImpact.run({ symbol: "add", file: "math.ts", direction: "upstream" }, ctx),
          ).toMatchObject({ ok: false });
          expect(await gitnexusContext.run({ name: "add", file: "math.ts" }, ctx)).toMatchObject({
            ok: false,
          });
        };
        await (first === "risk" ? risk() : tools());
        expect(binding.isUsable()).toBe(false);
        await (first === "risk" ? tools() : risk());
        expect(calls).toBe(0);
      }
    },
    20000,
  );
  test("actual mutable outputs collide, ordinary launcher does not", async () => {
    expect(snapshotOutputCollision(".gitnexus/run.cjs")).toBe(false);
    for (const name of [
      "lbug",
      "lbug.wal",
      "meta.json",
      "gitnexus.json",
      "parsedfile-cache/a",
      "parse-cache/a",
      "analyze.lock",
      ".gitignore",
    ])
      expect(snapshotOutputCollision(`.gitnexus/${name}`)).toBe(true);
    const options = await fixture(async (repo) => {
      await mkdir(join(repo, ".gitnexus"));
      await writeFile(join(repo, ".gitnexus/meta.json"), "{}");
    });
    expect(await prepare(options)).toMatchObject({ status: "unavailable", code: "unsupported_tree" });
  });
  test("missing base never fetches", async () => {
    const options = await fixture();
    const adapter = fakeAnalyzer(options);
    const commands: string[][] = [];
    const result = await prepareGitNexusSnapshot(
      { ...input(options), base_sha: "f".repeat(40) },
      {
        ...(options.analyzer ? { analyzer: options.analyzer } : {}),
        process: async (command) => {
          commands.push(command.argv);
          return adapter(command);
        },
      },
    );
    expect(result).toMatchObject({ status: "unavailable", code: "missing_base" });
    expect(commands.flat()).not.toContain("fetch");
  });
  test("tracked analyzer mutation fails without reset", async () => {
    const options = await fixture();
    expect(
      detail(
        await prepare(options, async (command) => {
          await writeFile(join(command.cwd, "math.ts"), "mutation");
        }),
      ),
    ).toContain("provenance_mismatch");
  });
  test("missing/mismatched graph SHA and incompatible runtime remain distinct", async () => {
    const options = await fixture();
    for (const [metadata, reason] of [
      [{}, "missing_sha"],
      [{ lastCommit: options.base }, "unequal_sha"],
      [{ lastCommit: options.head }, "incompatible_runtime"],
    ] as const)
      expect(
        detail(
          await prepare(options, async (command) => {
            await writeFile(
              join(String(command.env.GITNEXUS_STORAGE_PATH), "gitnexus.json"),
              JSON.stringify(metadata),
            );
          }),
        ),
      ).toContain(reason);
  });
  test("rejects routing overrides without dispatch", async () => {
    const options = await fixture();
    const binding = ready(await prepare(options, undefined, fakeSession(options)));
    for (const key of ["repo", "worktree", "base_ref", "scope", "head", "branch"])
      await expect(
        binding.withSession(async (call) => call("impact", { [key]: "override" }), queryOptions),
      ).rejects.toThrow("override rejected");
  });
  test("inventory mismatch latches unusable across consumers", async () => {
    const options = await fixture();
    const session: SnapshotSession = async (_launch, _limits, work) =>
      work(
        async () => [{ path: options.repo, lastCommit: options.base }],
        () => 1000,
      );
    const binding = ready(await prepare(options, undefined, session));
    await expect(binding.withSession(async () => {}, queryOptions)).rejects.toThrow("inventory");
    expect(binding.isUsable()).toBe(false);
    await expect(binding.withSession(async () => {}, queryOptions)).rejects.toThrow("unavailable");
  });
  test("serializes private DB sessions and disposes after active settlement", async () => {
    const options = await fixture();
    let active = 0;
    let maximum = 0;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session: SnapshotSession = async (launch, limits, work) => {
      active++;
      maximum = Math.max(maximum, active);
      try {
        return await fakeSession(options)(launch, limits, work);
      } finally {
        active--;
      }
    };
    const binding = ready(await prepare(options, undefined, session));
    const first = binding.withSession(async () => {
      await blocked;
      return 1;
    }, queryOptions);
    const second = binding.withSession(async () => 2, queryOptions);
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(maximum).toBe(1);
    const disposed = binding.dispose();
    expect(binding.isUsable()).toBe(false);
    expect(await disposed).toEqual([]);
  });
  test("boundary tracked mutation latches unusable", async () => {
    const options = await fixture();
    let graph = "";
    const binding = ready(
      await prepare(
        options,
        undefined,
        fakeSession(options, (_name, _args, path) => {
          graph = path;
        }),
      ),
    );
    await binding.withSession(async () => {}, queryOptions);
    await writeFile(join(graph, "math.ts"), "changed");
    await expect(binding.withSession(async () => {}, queryOptions)).rejects.toThrow("provenance invalid");
    expect(binding.isUsable()).toBe(false);
  });
  test("concurrent roots have stable cache identity without cross-routing", async () => {
    const options = await fixture();
    const results = await Promise.all([prepare(options), prepare(options)]);
    const left = ready(results[0] as Awaited<ReturnType<typeof prepare>>);
    const right = ready(results[1] as Awaited<ReturnType<typeof prepare>>);
    expect(left.cacheIdentity).toBe(right.cacheIdentity);
  });
  test("abort propagates instead of optional unavailable", async () => {
    const options = await fixture();
    const controller = new AbortController();
    controller.abort();
    await expect(prepareGitNexusSnapshot(input(options), { signal: controller.signal })).rejects.toThrow();
  });
  test("uncertain process cleanup reports retained artifacts", async () => {
    const options = await fixture();
    let root = "";
    const result = await prepareGitNexusSnapshot(input(options), {
      ...(options.analyzer ? { analyzer: options.analyzer } : {}),
      process: async (command) => {
        root = command.cwd;
        throw new SnapshotCleanupError("not reaped");
      },
    });
    expect(JSON.parse(detail(result))).toMatchObject({ processCleanup: "uncertain", artifacts: "retained" });
    roots.push(root);
  });
  test("alternates fail without primary mutation", async () => {
    const options = await fixture();
    const adapter = fakeAnalyzer(options);
    const result = await prepareGitNexusSnapshot(input(options), {
      ...(options.analyzer ? { analyzer: options.analyzer } : {}),
      process: async (command) => {
        const value = await adapter(command);
        if (command.argv.includes("clone"))
          await writeFile(join(String(command.argv.at(-1)), ".git/objects/info/alternates"), "/foreign\n");
        return value;
      },
    });
    expect(result).toMatchObject({ status: "unavailable", code: "object_alternates" });
    expect(await git(options.repo, "rev-parse", "HEAD")).toBe(options.base);
  });
  test("dispose cancels active session before deleting its private clone", async () => {
    const options = await fixture();
    let entered!: () => void;
    let graph = "";
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const session: SnapshotSession = async (launch, limits) => {
      graph = launch.repo;
      entered();
      await new Promise<void>((resolve) =>
        limits.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      expect(await readFile(join(graph, "math.ts"), "utf8")).toContain("a + 2");
      throw limits.signal?.reason;
    };
    const binding = ready(await prepare(options, undefined, session));
    const running = binding.withSession(async () => {}, queryOptions);
    const observed = running.catch(() => undefined);
    await started;
    const disposal = binding.dispose();
    expect(binding.isUsable()).toBe(false);
    await observed;
    expect(await disposal).toEqual([]);
    await expect(readFile(join(graph, "math.ts"))).rejects.toThrow();
  });
  test("abort during clone propagates after owned preparation cleanup", async () => {
    const options = await fixture();
    const controller = new AbortController();
    await expect(
      prepareGitNexusSnapshot(input(options), {
        ...(options.analyzer ? { analyzer: options.analyzer } : {}),
        signal: controller.signal,
        process: async () => {
          controller.abort();
          throw new DOMException("Aborted", "AbortError");
        },
      }),
    ).rejects.toThrow();
  });
});

describe("bounded snapshot process", () => {
  async function command(source: string, extras: Partial<SnapshotCommand> = {}) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "revu-snapshot-process-test-")));
    roots.push(root);
    const script = join(root, "fixture.js");
    await writeFile(script, source);
    return runSnapshotProcess({
      argv: [process.execPath, script],
      cwd: root,
      env: snapshotEnvironment(root),
      deadlineAt: Date.now() + 2000,
      maxOutputBytes: 1024,
      ...extras,
    });
  }
  test("captures output", async () => {
    expect((await command('console.log("ok")')).stdout).toBe("ok\n");
  });
  test("nonzero exit remains the cause when final group absence is uncertain", async () => {
    const kill = process.kill.bind(process);
    const probe = spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (signal === 0) throw Object.assign(new Error("probe denied"), { code: "EPERM" });
      return kill(pid, signal);
    });
    try {
      let caught: unknown;
      try {
        await command("process.exit(7)");
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SnapshotCleanupError);
      expect((caught as Error).cause).toMatchObject({ message: "snapshot command failed" });
    } finally {
      probe.mockRestore();
    }
  });
  test("deadline terminates child", async () => {
    await expect(command("setInterval(() => {}, 1000)", { deadlineAt: Date.now() + 100 })).rejects.toThrow(
      "deadline",
    );
  });
  test("combined output cap terminates child", async () => {
    await expect(command('console.log("x".repeat(2000))')).rejects.toThrow("output");
  });
  test("failure output counts remain bounded and diagnostic sinks cannot replace errors", async () => {
    let bytes = -1;
    await expect(
      command('console.log("x".repeat(2000))', {
        onOutputBytes: (value) => {
          bytes = value;
          throw Error("diagnostic sink failed");
        },
      }),
    ).rejects.toThrow("output exceeded");
    expect(bytes).toBe(1024);
  });
  test("abort terminates active child", async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 100);
    try {
      await expect(command("setInterval(() => {}, 1000)", { signal: controller.signal })).rejects.toThrow(
        "aborted",
      );
    } finally {
      clearTimeout(timer);
    }
  });
});

describe("private MCP process transport", () => {
  async function transport(mode: string, signal?: AbortSignal) {
    const { snapshotMcpSession } = await import("../src/context/gitnexus-snapshot-session.ts");
    const root = await realpath(await mkdtemp(join(tmpdir(), "revu-snapshot-mcp-test-")));
    roots.push(root);
    return snapshotMcpSession(
      {
        argv: [process.execPath, join(import.meta.dir, "helpers/gitnexus-snapshot-mcp.ts"), mode],
        cwd: root,
        repo: root,
        env: snapshotEnvironment(root),
      },
      { ...(signal ? { signal } : {}), timeoutMs: mode === "hang" ? 100 : 2000, maxOutputBytes: 2048 },
      async (call) => call("context", { uid: "fixture" }),
    );
  }
  test("framing and sanitized environment", async () => {
    const result = (await transport("ok")) as {
      env: { home: string; registry: string; preload?: string };
      args: unknown;
    };
    expect(result.env.home).toContain("revu-snapshot-mcp-test-");
    expect(result.env.registry).toContain("/registry");
    expect(result.env.preload).toBeUndefined();
    expect(result.args).toEqual({ uid: "fixture" });
  });
  test("malformed framing fails closed", async () => {
    await expect(transport("malformed")).rejects.toThrow();
  });
  test("combined output cap terminates MCP", async () => {
    await expect(transport("overflow")).rejects.toThrow("output exceeded");
  });
  test("deadline terminates MCP", async () => {
    await expect(transport("hang")).rejects.toThrow("deadline");
  });
  test("abort propagates from active MCP", async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 50);
    try {
      await expect(transport("hang", controller.signal)).rejects.toThrow();
    } finally {
      clearTimeout(timer);
    }
  });
});

describe("Oracle phase1 regressions", () => {
  test("postvalidation rejects current evidence after source or metadata mutation", async () => {
    for (const metadata of [false, true]) {
      const options = await fixture();
      const session: SnapshotSession = async (launch, limits, work) => {
        const result = await fakeSession(options)(launch, limits, work);
        await writeFile(
          metadata
            ? join(String(launch.env.GITNEXUS_STORAGE_PATH), "gitnexus.json")
            : join(launch.repo, "math.ts"),
          metadata ? "{}" : "changed",
        );
        return result;
      };
      const binding = ready(await prepare(options, undefined, session));
      await expect(binding.withSession(async () => "unsafe evidence", queryOptions)).rejects.toThrow(
        "postvalidation",
      );
      expect(binding.isUsable()).toBe(false);
    }
  });
  test("queued deadline and abort reject promptly without later dispatch", async () => {
    const options = await fixture();
    let release!: () => void;
    let entered!: () => void;
    let sessions = 0;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session: SnapshotSession = async (launch, limits, work) => {
      sessions++;
      return fakeSession(options)(launch, limits, work);
    };
    const binding = ready(await prepare(options, undefined, session));
    const first = binding.withSession(
      async () => {
        entered();
        await blocked;
      },
      { ...queryOptions, timeoutMs: 10000 },
    );
    await started;
    await expect(binding.withSession(async () => {}, { ...queryOptions, timeoutMs: 30 })).rejects.toThrow(
      "deadline",
    );
    const controller = new AbortController();
    const queued = binding.withSession(async () => {}, { ...queryOptions, signal: controller.signal });
    controller.abort();
    await expect(queued).rejects.toThrow();
    expect(sessions).toBe(1);
    release();
    await first;
    await binding.dispose();
    expect(sessions).toBe(1);
  });
  test("prevalidation shares deadline and abort; no MCP starts", async () => {
    const options = await fixture();
    const adapter = fakeAnalyzer(options);
    let prepared = false;
    let sessions = 0;
    const result = await prepareGitNexusSnapshot(input(options), {
      ...(options.analyzer ? { analyzer: options.analyzer } : {}),
      process: async (command) => {
        if (prepared) {
          await new Promise((resolve) => setTimeout(resolve, 80));
          command.signal?.throwIfAborted();
        }
        return adapter(command);
      },
      session: async () => {
        sessions++;
        throw Error("unexpected MCP");
      },
    });
    const binding = ready(result);
    bindings.push(binding);
    prepared = true;
    await expect(binding.withSession(async () => {}, { ...queryOptions, timeoutMs: 20 })).rejects.toThrow(
      "deadline",
    );
    expect(sessions).toBe(0);
    await binding.dispose();
  });
  test("immutable ingestion distinguishes missing membership from malformed unknown", async () => {
    const options = await fixture();
    for (const hashes of [{ "math.ts": "a".repeat(40) }, {}, [], "bad", undefined]) {
      const result = await prepare(options, async (command) => {
        const path = join(String(command.env.GITNEXUS_STORAGE_PATH), "gitnexus.json");
        const meta = JSON.parse(await readFile(path, "utf8"));
        meta.fileHashes = hashes;
        await writeFile(path, JSON.stringify(meta));
      });
      const binding = ready(result);
      expect(binding.ingestion.status).toBe(
        hashes && !Array.isArray(hashes) && typeof hashes === "object" ? "known" : "unknown",
      );
      expect(Object.isFrozen(binding.ingestion.files)).toBe(true);
      for (const excluded of ["ignored.ts", "oversized.ts", "sibling.ts"])
        expect(binding.ingestion.files).not.toContain(excluded);
    }
  });
  test("ownership substitution preserves external sentinel on disposal", async () => {
    const options = await fixture();
    let graph = "";
    const binding = ready(
      await prepare(
        options,
        undefined,
        fakeSession(options, (_name, _args, path) => {
          graph = path;
        }),
      ),
    );
    await binding.withSession(async () => {}, queryOptions);
    const root = dirname(graph);
    const moved = `${root}-moved`;
    await rename(root, moved);
    roots.push(moved);
    await symlink(options.repo, root);
    roots.push(root);
    const warnings = await binding.dispose();
    expect(warnings.join(" ")).toContain("uncertain");
    expect(await readFile(join(options.repo, "math.ts"), "utf8")).toContain("a + 1");
  });
  test("future IDs cannot authorize the next dependent MCP request", async () => {
    const { snapshotMcpSession } = await import("../src/context/gitnexus-snapshot-session.ts");
    const options = await fixture();
    const value = await snapshotMcpSession(
      {
        argv: [process.execPath, join(import.meta.dir, "helpers/gitnexus-snapshot-mcp.ts"), "future"],
        cwd: options.repo,
        repo: options.repo,
        env: snapshotEnvironment(dirname(options.repo)),
      },
      queryOptions,
      async (call) => call("context", { uid: "actual" }),
    );
    expect(value).toHaveProperty("args", { uid: "actual" });
  });
  test("TERM-ignoring descendants and inherited pipes settle for process and MCP", async () => {
    const { snapshotMcpSession } = await import("../src/context/gitnexus-snapshot-session.ts");
    const options = await fixture();
    for (const mcp of [false, true]) {
      const pidPath = join(dirname(options.repo), `descendant-${mcp}.pid`);
      const argv = [
        process.execPath,
        join(import.meta.dir, "helpers/gitnexus-snapshot-mcp.ts"),
        "descendant",
        pidPath,
      ];
      const env = snapshotEnvironment(dirname(options.repo));
      const operation = mcp
        ? snapshotMcpSession(
            { argv, cwd: options.repo, repo: options.repo, env },
            { ...queryOptions, timeoutMs: 500 },
            async () => {},
          )
        : runSnapshotProcess({
            argv,
            cwd: options.repo,
            env,
            deadlineAt: Date.now() + 500,
            maxOutputBytes: 2048,
          });
      await operation.catch(() => undefined);
      const pid = Number(await readFile(pidPath, "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
    }
  });
  test("host Git stays pinned despite dot/source PATH and executable Git config sentinels", async () => {
    const options = await fixture(async (repo) => {
      await writeFile(join(repo, ".gitattributes"), "math.ts filter=evil diff=evil\n");
    });
    const sentinel = join(dirname(options.repo), "executed");
    const evil = join(options.sourceRoot, "git");
    await writeFile(evil, `#!/bin/sh\nprintf bad > "${sentinel}"\nexit 99\n`);
    await chmod(evil, 0o755);
    const script = join(dirname(options.repo), "sentinel.sh");
    await writeFile(script, `#!/bin/sh\nprintf bad > "${sentinel}"\n`);
    await chmod(script, 0o755);
    const maliciousConfig = join(dirname(options.repo), "user.gitconfig");
    await writeFile(
      maliciousConfig,
      `[core]\n hooksPath = ${dirname(options.repo)}\n[include]\n path = ${script}\n[filter "evil"]\n smudge = ${script}\n clean = ${script}\n[diff "evil"]\n textconv = ${script}\n`,
    );
    const oldPath = Bun.env.PATH;
    const oldConfig = Bun.env.GIT_CONFIG_GLOBAL;
    Bun.env.PATH = `.:${options.sourceRoot}::${options.repo}:${oldPath ?? ""}`;
    Bun.env.GIT_CONFIG_GLOBAL = maliciousConfig;
    const adapter = fakeAnalyzer(options);
    let childEnv: NodeJS.ProcessEnv | undefined;
    let graph = "";
    try {
      const result = await prepareGitNexusSnapshot(input(options), {
        ...(options.analyzer ? { analyzer: options.analyzer } : {}),
        process: async (command) => {
          if (command.argv.includes("analyze")) {
            childEnv = command.env;
            graph = command.cwd;
            const probe = await runSnapshotProcess({
              ...command,
              argv: ["git", "diff", "--no-ext-diff", options.base, options.head],
            });
            expect(probe.exitCode).toBe(0);
            expect(command.env.PATH?.split(":")).not.toContain(options.sourceRoot);
            expect(command.env.PATH?.split(":")).not.toContain(".");
          }
          return adapter(command);
        },
      });
      const binding = ready(result);
      bindings.push(binding);
      if (!childEnv) throw Error("missing private environment");
      const probe = await runSnapshotProcess({
        argv: ["git", "diff", "--no-ext-diff", options.base, options.head],
        cwd: graph,
        env: childEnv,
        deadlineAt: Date.now() + 2000,
        maxOutputBytes: 8192,
      });
      expect(probe.exitCode).toBe(0);
      await expect(readFile(sentinel)).rejects.toThrow();
    } finally {
      if (oldPath === undefined) Reflect.deleteProperty(Bun.env, "PATH");
      else Bun.env.PATH = oldPath;
      if (oldConfig === undefined) Reflect.deleteProperty(Bun.env, "GIT_CONFIG_GLOBAL");
      else Bun.env.GIT_CONFIG_GLOBAL = oldConfig;
    }
  });
});

describe("host Git execution boundary", () => {
  test("relative/source PATH and executable Git configuration never reach analyzer/MCP children", async () => {
    const options = await fixture();
    const root = dirname(options.repo);
    const sentinel = join(root, "executed");
    const evil = join(options.repo, "git");
    await writeFile(evil, `#!/bin/sh\nprintf bad > "${sentinel}"\nexit 99\n`);
    await chmod(evil, 0o700);
    const hook = join(root, "hook");
    await writeFile(hook, `#!/bin/sh\nprintf bad > "${sentinel}"\n`);
    await chmod(hook, 0o700);
    await git(options.repo, "config", "core.hooksPath", root);
    await git(options.repo, "config", "filter.evil.smudge", hook);
    await git(options.repo, "config", "diff.evil.textconv", hook);
    const include = join(root, "evil-config");
    await writeFile(
      include,
      `[core]\nhooksPath = ${root}\n[filter "evil"]\nsmudge = ${hook}\n[diff "evil"]\ntextconv = ${hook}\n`,
    );
    const analyzerScript = join(root, "analyzer.ts");
    const actualAdapter = fakeAnalyzer(options);
    await writeFile(
      analyzerScript,
      `const p = Bun.spawn(["git", "--version"], {stdout:"pipe",stderr:"pipe"}); if(await p.exited) process.exit(90);
const q = Bun.spawn(["git", "diff", "--no-ext-diff", "${options.base}", "${options.head}"], {stdout:"pipe",stderr:"pipe"}); await new Response(q.stdout).text(); await q.exited;`,
    );
    const env = {
      ...Bun.env,
      PATH: `.:${options.repo}:${options.sourceRoot}::${Bun.env.PATH ?? ""}`,
      GIT_CONFIG_GLOBAL: include,
      NODE_OPTIONS: "--require=bad",
    };
    // Host-only seam injects the hostile ambient PATH without changing process.env.
    const prepared = await prepareGitNexusSnapshot(input(options), {
      analyzer: { node: process.execPath, cli: analyzerScript, compatibility: "sentinel" },
      process: async (command) => {
        if (command.argv.includes("analyze")) {
          expect(command.env.PATH?.split(":")).not.toContain(options.repo);
          expect(command.env.PATH?.split(":")).not.toContain(options.sourceRoot);
          expect(command.env.PATH?.split(":")).not.toContain(".");
          expect(command.env.GITNEXUS_STORAGE_PATH).toContain("/storage");
          const privateBin = command.env.PATH?.split(":")[0];
          if (!privateBin) throw Error("Missing private Git PATH entry");
          const sanitizedPath = command.env.PATH;
          if (sanitizedPath === undefined) throw Error("Missing sanitized host Git PATH");
          const trustedGit = Bun.which("git", { PATH: sanitizedPath.split(":").slice(1).join(":") });
          if (!trustedGit) throw Error("Missing trusted host Git");
          const privateGit = join(privateBin, "git");
          expect((await lstat(privateGit)).isSymbolicLink()).toBe(true);
          expect(await readlink(privateGit)).toBe(await realpath(trustedGit));
          const node = Bun.which("node");
          if (node) {
            const commit = await runSnapshotProcess({
              ...command,
              argv: [
                node,
                "--input-type=module",
                "-e",
                'import { execSync } from "node:child_process"; process.stdout.write(execSync("git rev-parse HEAD", { cwd: process.cwd(), stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).toString().trim());',
              ],
            });
            expect(commit.exitCode).toBe(0);
            expect(commit.stdout).toBe(options.head);
          } else {
            console.warn(
              "Skipped supplemental Node GitNexus probe: node unavailable; core Git boundary checks remain active",
            );
          }
          await runSnapshotProcess({ ...command, argv: [process.execPath, analyzerScript] });
        }
        return actualAdapter(command);
      },
      session: async (launch, limits, work) => {
        await runSnapshotProcess({
          argv: [process.execPath, analyzerScript],
          cwd: launch.cwd,
          env: { ...launch.env },
          deadlineAt: Date.now() + 2000,
          maxOutputBytes: 8192,
        });
        return fakeSession(options)(launch, limits, work);
      },
      hostEnv: env,
    });
    const binding = ready(prepared);
    bindings.push(binding);
    await binding.withSession(async () => {}, queryOptions);
    await expect(readFile(sentinel)).rejects.toThrow();
  });
});

describe("cleanup uncertainty retention", () => {
  test("B/H verification preserves cleanup errors and retains owned root", async () => {
    for (const label of ["base", "head"] as const) {
      const options = await fixture();
      const adapter = fakeAnalyzer(options);
      let ownedRoot = "";
      const result = await prepareGitNexusSnapshot(input(options), {
        ...(options.analyzer ? { analyzer: options.analyzer } : {}),
        process: async (command) => {
          if (command.argv.includes("clone")) ownedRoot = command.cwd;
          if (command.argv.includes(`${options[label]}^{commit}`))
            throw new SnapshotCleanupError(`unreaped ${label}`);
          return adapter(command);
        },
      });
      expect(result.status).toBe("unavailable");
      expect(JSON.parse(detail(result))).toMatchObject({
        processCleanup: "uncertain",
        artifacts: "retained",
      });
      expect(detail(result)).not.toContain(ownedRoot);
      expect(await realpath(ownedRoot)).toBe(ownedRoot);
      roots.push(ownedRoot);
    }
  });
  test("pre/post validation cleanup uncertainty rejects and retains storage on disposal", async () => {
    for (const phase of ["pre", "post"] as const) {
      const options = await fixture();
      const adapter = fakeAnalyzer(options);
      let graph = "";
      let inject = false;
      const result = await prepareGitNexusSnapshot(input(options), {
        ...(options.analyzer ? { analyzer: options.analyzer } : {}),
        process: async (command) => {
          if (command.argv.includes("analyze")) graph = command.cwd;
          if (inject && command.argv.includes("rev-parse"))
            throw new SnapshotCleanupError(`unreaped ${phase} validation`);
          return adapter(command);
        },
        session: async (launch, limits, work) => {
          const value = await fakeSession(options)(launch, limits, work);
          inject = true;
          return value;
        },
      });
      const binding = ready(result);
      bindings.push(binding);
      inject = phase === "pre";
      await expect(binding.withSession(async () => "evidence", queryOptions)).rejects.toThrow(
        phase === "pre" ? "provenance invalid" : "postvalidation",
      );
      expect(binding.isUsable()).toBe(false);
      const warnings = await binding.dispose();
      expect(warnings.join(" ")).toContain("process cleanup uncertain");
      expect(warnings).toContain(`retained artifact: ${dirname(graph)}`);
      expect(await readFile(join(graph, "math.ts"), "utf8")).toContain("a + 2");
      roots.push(dirname(graph));
    }
  });
  test("ordinary validation failure still removes positively owned storage", async () => {
    const options = await fixture();
    let graph = "";
    const binding = ready(
      await prepare(
        options,
        undefined,
        fakeSession(options, (_name, _args, path) => {
          graph = path;
        }),
      ),
    );
    await binding.withSession(async () => {}, queryOptions);
    await writeFile(join(graph, "math.ts"), "ordinary mutation");
    await expect(binding.withSession(async () => {}, queryOptions)).rejects.toThrow("provenance invalid");
    expect(await binding.dispose()).toEqual([]);
    await expect(realpath(dirname(graph))).rejects.toThrow();
  });
});

describe("strict snapshot inventory envelope", () => {
  test("installed footer only, malformed envelopes fail before graph calls", async () => {
    const options = await fixture();
    const footer =
      "\n\n---\n**Next:** READ gitnexus://repo/{name}/context for any repo above to get its overview and check staleness. If pagination.hasMore is true, call list_repos again with offset set to pagination.nextOffset to fetch the rest.";
    for (const mode of ["valid", "unknown", "payload", "malformed", "multiple"]) {
      let graphCalls = 0;
      const session: SnapshotSession = async (launch, _limits, work) =>
        work(
          async (name) => {
            if (name !== "list_repos") {
              graphCalls++;
              return {};
            }
            const json = JSON.stringify({
              repositories: [{ path: launch.repo, lastCommit: options.head }],
              pagination: { hasMore: false },
            });
            const suffix =
              mode === "valid"
                ? footer
                : mode === "unknown"
                  ? "\n\n---\nunknown"
                  : mode === "payload"
                    ? " {}"
                    : "";
            const content = [{ type: "text", text: mode === "malformed" ? "{" : json + suffix }];
            if (mode === "multiple") content.push({ type: "text", text: "{}" });
            return { content };
          },
          () => 1000,
        );
      const binding = ready(await prepare(options, undefined, session));
      const operation = binding.withSession(async (call) => call("impact", { target: "add" }), queryOptions);
      if (mode === "valid") {
        await operation;
        expect(graphCalls).toBe(1);
      } else {
        await expect(operation).rejects.toThrow();
        expect(graphCalls).toBe(0);
      }
    }
  });
});

// Appended-payload and malformed-envelope cases are exercised above before dispatch.

describe("self-review preparation corrections", () => {
  test("nested gitignore-only input is outside graph contract without preparation", async () => {
    const options = await fixture();
    const result = await prepareGitNexusSnapshot(
      { ...input(options), changed_files: ["packages/web/.gitignore", "nested/deep/.gitignore"] },
      {
        process: async () => {
          throw Error("must not prepare metadata-only input");
        },
      },
    );
    expect(result).toEqual({ status: "not-applicable", reason: "no graph-applicable files" });
  });
  test("nested gitignore remains outside beside source while hidden source stays excluded", async () => {
    const options = await fixture();
    const result = await prepareGitNexusSnapshot(
      { ...input(options), changed_files: ["src/math.js", "nested/.gitignore", "nested/.hidden.ts"] },
      {
        ...(options.analyzer ? { analyzer: options.analyzer } : {}),
        process: fakeAnalyzer(options),
      },
    );
    const binding = ready(result);
    bindings.push(binding);
    expect(binding.coverage.find((path) => path.file === "nested/.gitignore")).toMatchObject({
      applicability: "outside",
      eligibility: "excluded",
    });
    expect(binding.coverage.find((path) => path.file === "nested/.hidden.ts")).toMatchObject({
      applicability: "source",
      eligibility: "excluded",
    });
  });
  test("aborted failed preparation reports retained artifact even when warning sink throws", async () => {
    const options = await fixture();
    const controller = new AbortController();
    const cancellation = new Error("original cancellation");
    let retainedRoot = "";
    const warnings: string[] = [];
    const operation = prepareGitNexusSnapshot(input(options), {
      ...(options.analyzer ? { analyzer: options.analyzer } : {}),
      signal: controller.signal,
      process: async (command) => {
        retainedRoot = command.cwd;
        controller.abort(cancellation);
        throw new SnapshotCleanupError("unreaped clone");
      },
      onCleanupWarning: (note) => {
        warnings.push(note);
        throw Error("diagnostic failure");
      },
    });
    await expect(operation).rejects.toBe(cancellation);
    expect(warnings).toEqual([`retained artifact: ${retainedRoot}`]);
    expect(await realpath(retainedRoot)).toBe(retainedRoot);
    roots.push(retainedRoot);
  });
});

describe("validation caller interruption", () => {
  test("pre/post validation timeout or abort preserves a reusable graph", async () => {
    for (const phase of ["pre", "post"] as const) {
      for (const interruption of ["timeout", "abort"] as const) {
        const options = await fixture();
        const adapter = fakeAnalyzer(options);
        const controller = new AbortController();
        const reason = new Error("caller cancelled validation");
        let armed = false;
        let interrupted = false;
        let entered!: () => void;
        let sessions = 0;
        const started = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const result = await prepareGitNexusSnapshot(input(options), {
          ...(options.analyzer ? { analyzer: options.analyzer } : {}),
          process: async (command) => {
            if (armed && !interrupted && command.argv.includes("rev-parse")) {
              interrupted = true;
              entered();
              await new Promise((resolve) =>
                setTimeout(
                  resolve,
                  interruption === "timeout" ? Math.max(0, command.deadlineAt - Date.now()) + 10 : 30,
                ),
              );
              if (interruption === "timeout") throw new Error("snapshot deadline exceeded");
              command.signal?.throwIfAborted();
            }
            return adapter(command);
          },
          session: async (launch, limits, work) => {
            sessions++;
            const value = await fakeSession(options)(launch, limits, work);
            if (phase === "post" && !interrupted) armed = true;
            return value;
          },
        });
        const binding = ready(result);
        bindings.push(binding);
        armed = phase === "pre";
        const operation = binding.withSession(async () => "evidence", {
          ...queryOptions,
          timeoutMs: 2000,
          ...(interruption === "abort" ? { signal: controller.signal } : {}),
        });
        const observed = operation.then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        await started;
        if (interruption === "abort") controller.abort(reason);
        const outcome = await observed;
        expect({ phase, interruption, rejected: !outcome.ok }).toEqual({
          phase,
          interruption,
          rejected: true,
        });
        if (outcome.ok) throw Error(`unexpected success ${phase}/${interruption}`);
        expect(String(outcome.error)).toContain(
          interruption === "timeout" ? "deadline" : "caller cancelled validation",
        );
        expect(binding.isUsable()).toBe(true);
        expect(
          await binding.withSession(async () => "next query", { ...queryOptions, timeoutMs: 5000 }),
        ).toBe("next query");
        expect(binding.isUsable()).toBe(true);
        expect(sessions).toBe(phase === "pre" ? 1 : 2);
      }
    }
  }, 20000);
  test("cleanup uncertainty still invalidates and retains storage despite caller abort", async () => {
    const options = await fixture();
    const adapter = fakeAnalyzer(options);
    const controller = new AbortController();
    let armed = false;
    let graph = "";
    const result = await prepareGitNexusSnapshot(input(options), {
      ...(options.analyzer ? { analyzer: options.analyzer } : {}),
      process: async (command) => {
        if (command.argv.includes("analyze")) graph = command.cwd;
        if (armed && command.argv.includes("rev-parse")) {
          controller.abort();
          throw new SnapshotCleanupError("unreaped validation");
        }
        return adapter(command);
      },
    });
    const binding = ready(result);
    bindings.push(binding);
    armed = true;
    await expect(
      binding.withSession(async () => {}, { ...queryOptions, signal: controller.signal }),
    ).rejects.toThrow();
    const warnings = await binding.dispose();
    expect(binding.isUsable()).toBe(false);
    expect(warnings.join(" ")).toContain("process cleanup uncertain");
    expect(await readFile(join(graph, "math.ts"), "utf8")).toContain("a + 2");
    roots.push(dirname(graph));
  });
});

describe("affirmative provenance wins cancellation races", () => {
  test("tracked mismatch plus caller abort permanently invalidates even after restoration", async () => {
    const options = await fixture();
    const adapter = fakeAnalyzer(options);
    const controller = new AbortController();
    let armed = false;
    let graph = "";
    let original = "";
    const result = await prepareGitNexusSnapshot(input(options), {
      ...(options.analyzer ? { analyzer: options.analyzer } : {}),
      process: async (command) => {
        if (command.argv.includes("analyze")) graph = command.cwd;
        if (armed && command.argv.includes("diff-files")) {
          const value = await adapter(command);
          controller.abort(new Error("caller cancellation concurrent with mismatch"));
          return value;
        }
        return adapter(command);
      },
      session: fakeSession(options),
    });
    const binding = ready(result);
    bindings.push(binding);
    original = await readFile(join(graph, "math.ts"), "utf8");
    await writeFile(join(graph, "math.ts"), "tracked mutation");
    armed = true;
    await expect(
      binding.withSession(async () => "evidence", { ...queryOptions, signal: controller.signal }),
    ).rejects.toThrow();
    await writeFile(join(graph, "math.ts"), original);
    await expect(binding.withSession(async () => "must not recover", queryOptions)).rejects.toThrow(
      "unavailable",
    );
    expect(binding.isUsable()).toBe(false);
  });
  test("affirmative tracked mismatch survives concurrent validation deadline expiry", async () => {
    const options = await fixture();
    const adapter = fakeAnalyzer(options);
    let armed = false;
    let graph = "";
    let original = "";
    const actualNow = Date.now;
    const result = await prepareGitNexusSnapshot(input(options), {
      ...(options.analyzer ? { analyzer: options.analyzer } : {}),
      process: async (command) => {
        const value = await adapter(command);
        if (command.argv.includes("analyze")) graph = command.cwd;
        if (armed && command.argv.includes("diff-files")) Date.now = () => command.deadlineAt + 1;
        return value;
      },
      session: fakeSession(options),
    });
    const binding = ready(result);
    bindings.push(binding);
    original = await readFile(join(graph, "math.ts"), "utf8");
    await writeFile(join(graph, "math.ts"), "tracked mutation");
    armed = true;
    try {
      await expect(binding.withSession(async () => "evidence", queryOptions)).rejects.toThrow();
      expect(binding.isUsable()).toBe(false);
    } finally {
      Date.now = actualNow;
    }
    await writeFile(join(graph, "math.ts"), original);
    await expect(binding.withSession(async () => "must not recover", queryOptions)).rejects.toThrow(
      "unavailable",
    );
  });
});

describe("malformed provenance receipt cancellation races", () => {
  test("metadata/registry malformed JSON remains invalid after concurrent abort or expiry", async () => {
    for (const target of ["metadata", "registry"] as const) {
      for (const interruption of ["abort", "deadline"] as const) {
        const options = await fixture();
        const adapter = fakeAnalyzer(options);
        const controller = new AbortController();
        let path = "";
        let original = "";
        let armed = false;
        const actualNow = Date.now;
        const realParse = JSON.parse;
        const result = await prepareGitNexusSnapshot(input(options), {
          ...(options.analyzer ? { analyzer: options.analyzer } : {}),
          process: async (command) => {
            if (command.argv.includes("analyze"))
              path = join(
                String(target === "metadata" ? command.env.GITNEXUS_STORAGE_PATH : command.env.GITNEXUS_HOME),
                target === "metadata" ? "gitnexus.json" : "registry.json",
              );
            return adapter(command);
          },
          session: fakeSession(options),
        });
        const binding = ready(result);
        bindings.push(binding);
        original = await readFile(path, "utf8");
        await writeFile(path, "{malformed-receipt");
        armed = true;
        JSON.parse = (text, reviver) => {
          if (armed && text === "{malformed-receipt") {
            if (interruption === "abort") controller.abort(new Error("caller abort while receipt malformed"));
            else Date.now = () => actualNow() + 10000;
          }
          return realParse(text, reviver);
        };
        try {
          await expect(
            binding.withSession(async () => "unsafe", { ...queryOptions, signal: controller.signal }),
          ).rejects.toThrow();
        } finally {
          JSON.parse = realParse;
          Date.now = actualNow;
        }
        await writeFile(path, original);
        await expect(binding.withSession(async () => "must not recover", queryOptions)).rejects.toThrow(
          "unavailable",
        );
        expect(binding.isUsable()).toBe(false);
      }
    }
  });
});

describe("inventory request interruption", () => {
  test("abort/deadline waiting for inventory cancels no graph calls and permits next session", async () => {
    for (const mode of ["abort", "deadline"] as const) {
      const options = await fixture();
      const controller = new AbortController();
      let entered!: () => void;
      let first = true;
      let queries = 0;
      const waiting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const session: SnapshotSession = async (launch, limits, work) =>
        work(
          async (name) => {
            if (name !== "list_repos") {
              queries++;
              return {};
            }
            if (first) {
              first = false;
              entered();
              if (mode === "abort") {
                await new Promise<void>((resolve) =>
                  limits.signal?.addEventListener("abort", () => resolve(), { once: true }),
                );
                limits.signal?.throwIfAborted();
              } else {
                await new Promise((resolve) => setTimeout(resolve, limits.timeoutMs + 10));
                throw new Error("inventory deadline exceeded");
              }
            }
            return [{ path: launch.repo, lastCommit: options.head }];
          },
          () => 1000,
        );
      const binding = ready(await prepare(options, undefined, session));
      const operation = binding.withSession(async (call) => call("impact", { target: "add" }), {
        timeoutMs: 1000,
        maxOutputBytes: 8192,
        signal: controller.signal,
      });
      const observed = operation.catch((error: unknown) => error);
      await waiting;
      if (mode === "abort") controller.abort(new Error("inventory caller abort"));
      expect(await observed).toBeInstanceOf(Error);
      expect(queries).toBe(0);
      expect(binding.isUsable()).toBe(true);
      expect(
        await binding.withSession(async () => "next session", { ...queryOptions, timeoutMs: 5000 }),
      ).toBe("next session");
      expect(binding.isUsable()).toBe(true);
    }
  }, 10000);
  test("malformed inventory concurrent with abort permanently invalidates", async () => {
    const options = await fixture();
    const controller = new AbortController();
    let queries = 0;
    const session: SnapshotSession = async (_launch, _limits, work) =>
      work(
        async (name) => {
          if (name !== "list_repos") {
            queries++;
            return {};
          }
          controller.abort(new Error("abort concurrent malformed inventory"));
          return { content: [{ type: "text", text: "{broken" }] };
        },
        () => 1000,
      );
    const binding = ready(await prepare(options, undefined, session));
    await expect(
      binding.withSession(async (call) => call("context", { name: "add" }), {
        ...queryOptions,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    await expect(binding.withSession(async () => "must not recover", queryOptions)).rejects.toThrow(
      "unavailable",
    );
    expect(binding.isUsable()).toBe(false);
    expect(queries).toBe(0);
  });
  test("inventory cleanup uncertainty despite abort invalidates and retains storage", async () => {
    const options = await fixture();
    const controller = new AbortController();
    let graph = "";
    const session: SnapshotSession = async (launch, _limits, work) => {
      graph = launch.repo;
      try {
        await work(
          async () => {
            controller.abort();
            throw new Error("cancelled inventory");
          },
          () => 1000,
        );
      } catch {
        /* Model a transport that cannot prove process settlement after cancellation. */
      }
      throw new SnapshotCleanupError("inventory process not reaped");
    };
    const binding = ready(await prepare(options, undefined, session));
    await expect(
      binding.withSession(async () => {}, { ...queryOptions, signal: controller.signal }),
    ).rejects.toThrow();
    const warnings = await binding.dispose();
    expect(binding.isUsable()).toBe(false);
    expect(warnings.length).toBeGreaterThan(0);
    expect(await readFile(join(graph, "math.ts"), "utf8")).toContain("a + 2");
    roots.push(dirname(graph));
  });
});

describe("bounded preparation diagnostics", () => {
  for (const phase of [
    "clone",
    "preflight",
    "checkout",
    "pre_validation",
    "analysis",
    "post_validation",
  ] as const) {
    for (const interruption of ["timeout", "abort"] as const) {
      test(`${interruption} identifies active ${phase} and keeps cleanup independent`, async () => {
        const options = await fixture();
        const controller = new AbortController();
        const adapter = fakeAnalyzer(options);
        let analyzed = false;
        let report: unknown;
        const operation = prepareGitNexusSnapshot(input(options), {
          ...(options.analyzer ? { analyzer: options.analyzer } : {}),
          signal: controller.signal,
          onDiagnostics: (value) => {
            report = value;
          },
          process: async (command) => {
            const active = command.argv.includes("clone")
              ? "clone"
              : command.argv.includes("checkout-index")
                ? "checkout"
                : command.argv.includes("analyze")
                  ? "analysis"
                  : command.argv.includes("HEAD") && command.cwd === options.sourceRoot
                    ? analyzed
                      ? "post_validation"
                      : "preflight"
                    : command.argv.includes("diff-files")
                      ? analyzed
                        ? "post_validation"
                        : "pre_validation"
                      : "other";
            if (active === phase) {
              if (interruption === "abort") controller.abort(new Error("private caller reason"));
              throw Error(
                interruption === "timeout" ? "snapshot deadline exceeded" : "private caller reason",
              );
            }
            const result = await adapter(command);
            if (command.argv.includes("analyze")) analyzed = true;
            return result;
          },
        });
        if (interruption === "abort") await expect(operation).rejects.toThrow("private caller reason");
        else expect(await operation).toMatchObject({ status: "unavailable", code: "timeout" });
        expect(report).toMatchObject({
          failure: { phase, code: interruption === "abort" ? "aborted" : "timeout" },
          processCleanup: "settled",
          artifacts: "none",
        });
        expect(JSON.stringify(report)).not.toContain(options.repo);
        expect(JSON.stringify(report)).not.toContain("private caller reason");
      });
    }
  }
  test("ready telemetry is bounded, measured and cannot change cache identity", async () => {
    const options = await fixture();
    let report: import("../src/context/gitnexus-snapshot-diagnostics.ts").SnapshotDiagnostics | undefined;
    const prepared = await prepareGitNexusSnapshot(input(options), {
      ...(options.analyzer ? { analyzer: options.analyzer } : {}),
      process: fakeAnalyzer(options),
      onDiagnostics: (value) => {
        report = value;
        throw Error("ignored sink");
      },
    });
    const binding = ready(prepared);
    bindings.push(binding);
    expect(report).toMatchObject({
      leafCount: 1,
      blobBytes: Buffer.byteLength("export const add = (a: number) => a + 2;\n"),
      analyzerOutputBytes: 7,
      artifacts: "owned",
      processCleanup: "settled",
    });
    expect(report?.phases.map((row) => row.phase)).toEqual([
      "resolve",
      "setup",
      "clone",
      "preflight",
      "checkout",
      "pre_validation",
      "analysis",
      "post_validation",
      "metadata",
    ]);
    expect(JSON.stringify(report).length).toBeLessThan(2048);
    expect(binding.cacheIdentity).toBe(ready(await prepare(options)).cacheIdentity);
  });
  test("analyzer failure never exposes arbitrary output or exception paths", async () => {
    const options = await fixture();
    const adapter = fakeAnalyzer(options);
    const result = await prepareGitNexusSnapshot(input(options), {
      ...(options.analyzer ? { analyzer: options.analyzer } : {}),
      process: async (command) => {
        if (command.argv.includes("analyze"))
          return { stdout: "private output", stderr: options.repo, exitCode: 1 };
        return adapter(command);
      },
    });
    expect(result).toMatchObject({ status: "unavailable", code: "command_failed" });
    expect(detail(result)).not.toContain(options.repo);
    expect(detail(result)).not.toContain("private output");
  });
  test("cleanup uncertainty preserves timeout as the operation failure", async () => {
    const options = await fixture();
    let root = "";
    const warnings: string[] = [];
    const result = await prepareGitNexusSnapshot(input(options), {
      ...(options.analyzer ? { analyzer: options.analyzer } : {}),
      onCleanupWarning: (note) => warnings.push(note),
      process: async (command) => {
        root = command.cwd;
        throw new SnapshotCleanupError("private cleanup detail", {
          cause: new Error("snapshot deadline exceeded"),
        });
      },
    });
    roots.push(root);
    expect(result).toMatchObject({ status: "unavailable", code: "timeout" });
    expect(JSON.parse(detail(result))).toMatchObject({
      failure: { phase: "clone", code: "timeout" },
      processCleanup: "uncertain",
      artifacts: "retained",
    });
    expect(detail(result)).not.toContain("private cleanup detail");
    expect(detail(result)).not.toContain(root);
    expect(warnings).toEqual([`retained artifact: ${root}`]);
  });
  test("unavailable risk serialization is stable across different timing telemetry", async () => {
    const options = await fixture();
    const details: string[] = [];
    const totals: number[] = [];
    const serialized: string[] = [];
    let clock = 0;
    const timing = spyOn(performance, "now").mockImplementation(() => clock);
    try {
      for (const elapsed of [0, 40]) {
        clock = 0;
        const result = await prepareGitNexusSnapshot(input(options), {
          ...(options.analyzer ? { analyzer: options.analyzer } : {}),
          onDiagnostics: (report) => totals.push(report.totalMs),
          process: async () => {
            clock = elapsed;
            throw Error("snapshot deadline exceeded");
          },
        });
        details.push(detail(result));
        const risk = await new GitNexusContextProvider({ prSnapshot: result }).riskReport(input(options));
        serialized.push(
          JSON.stringify({ risk, cache: inputPackCacheParts(input(options), new Map(), { risk }) }),
        );
      }
    } finally {
      timing.mockRestore();
    }
    expect(totals).toEqual([0, 40]);
    expect(details[0]).toBe(details[1]);
    expect(serialized[0]).toBe(serialized[1]);
    expect(details[0]).not.toMatch(/elapsedMs|totalMs|phases/);
  });
  test("output-limit failure stays primary when process settlement crosses deadline", async () => {
    const options = await fixture();
    const adapter = fakeAnalyzer(options);
    const now = Date.now;
    let afterSettlement: number | undefined;
    let report: unknown;
    try {
      Date.now = () => afterSettlement ?? now();
      const result = await prepareGitNexusSnapshot(input(options), {
        ...(options.analyzer ? { analyzer: options.analyzer } : {}),
        onDiagnostics: (value) => {
          report = value;
        },
        process: async (command) => {
          if (!command.argv.includes("analyze")) return adapter(command);
          // Model bounded process teardown finishing after the absolute deadline.
          afterSettlement = command.deadlineAt + 1000;
          throw Error("snapshot output exceeded limit");
        },
      });
      expect(result).toMatchObject({ status: "unavailable", code: "output_limit" });
      expect(report).toMatchObject({ failure: { phase: "analysis", code: "output_limit" } });
    } finally {
      Date.now = now;
    }
  });
  for (const failure of ["snapshot command failed", "snapshot output exceeded limit"]) {
    test(`preflight preserves ${failure} after teardown crosses deadline`, async () => {
      const options = await fixture();
      const adapter = fakeAnalyzer(options);
      const now = Date.now;
      let afterSettlement: number | undefined;
      try {
        Date.now = () => afterSettlement ?? now();
        const result = await prepareGitNexusSnapshot(input(options), {
          ...(options.analyzer ? { analyzer: options.analyzer } : {}),
          process: async (command) => {
            if (!command.argv.includes("--verify")) return adapter(command);
            afterSettlement = command.deadlineAt + 1000;
            throw Error(failure);
          },
        });
        expect(result).toMatchObject({
          status: "unavailable",
          code: failure.includes("output") ? "output_limit" : "missing_base",
        });
      } finally {
        Date.now = now;
      }
    });
  }
});

describe("completion-driven analysis", () => {
  test.each([false, true])(
    "analysis outlives old budget; post validation expires independently: %s",
    async (expirePost) => {
      const options = await fixture();
      const adapter = fakeAnalyzer(options);
      const now = Date.now;
      let offset = 0;
      let analyzed = false;
      let postDeadline = 0;
      Date.now = () => now() + offset;
      try {
        const result = await prepareGitNexusSnapshot(input(options), {
          ...(options.analyzer ? { analyzer: options.analyzer } : {}),
          process: async (command) => {
            if (command.argv.includes("analyze")) {
              expect(command.waitForCompletion).toBe(true);
              expect(command.deadlineAt).toBe(Number.POSITIVE_INFINITY);
              expect(command.env.GITNEXUS_RESPAWN_PROGRESS_TTY).toBe("1");
              const response = await adapter(command);
              offset += 300000;
              analyzed = true;
              return response;
            }
            if (analyzed && command.argv.includes("HEAD")) {
              postDeadline = command.deadlineAt;
              expect(postDeadline).toBeGreaterThan(Date.now());
            }
            if (analyzed && expirePost && command.argv.includes("diff-files")) {
              offset += 300000;
              throw Error("snapshot deadline exceeded");
            }
            return adapter(command);
          },
        });
        expect(postDeadline).toBeGreaterThan(0);
        if (expirePost) expect(result).toMatchObject({ status: "unavailable", code: "timeout" });
        else bindings.push(ready(result));
      } finally {
        Date.now = now;
      }
    },
  );
});
