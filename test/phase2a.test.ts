import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupWorktree, git as sharedGit } from "../src/input/git.ts";
import { preparePrInput } from "../src/input/pr.ts";
import { classifyDeltaHunks, classifyScopedDeltaHunks } from "../src/stages/delta.ts";
import { GhVcsProvider } from "../src/vcs/gh.ts";
import { git as checkedGit, killLiveSubprocesses } from "./helpers/subprocess.ts";

afterEach(killLiveSubprocesses);

const a = "a".repeat(40);
const b = "b".repeat(40);
function meta(number = 7) {
  return {
    number,
    baseRefName: "main",
    baseRefOid: a,
    headRefName: "fork",
    headRefOid: b,
    author: { login: "alice" },
  };
}
describe("GhVcsProvider", () => {
  test("uses gh argv and preserves patch output", async () => {
    const { dir, bin, log } = await fakeGh("view-diff");
    try {
      const gh = new GhVcsProvider(bin);
      const info = await gh.prInfo({ repo: "Owner/repo", number: 7 });
      expect(info.head_sha).toBe(b);
      const diff = await gh.prDiff({ repo: "owner/repo", number: 7 });
      expect(diff.endsWith("\n\n")).toBe(true);
      expect(JSON.parse(await readFile(log, "utf8")).args).toEqual([
        "pr",
        "diff",
        "7",
        "--patch",
        "--repo",
        "owner/repo",
      ]);
      expect(info.repo).toBe("owner/repo");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("validates metadata and check failure", async () => {
    const bad = await fakeGh("bad");
    try {
      await expect(new GhVcsProvider(bad.bin).prInfo({ repo: "o/r", number: 1 })).rejects.toThrow("bad");
      expect((await new GhVcsProvider(bad.bin).check()).ok).toBe(false);
    } finally {
      await rm(bad.dir, { recursive: true, force: true });
    }
  });
  test("requests evidence fields while accepting legacy responses without them", async () => {
    const { dir, bin, log } = await fakeGh("view-diff");
    try {
      const info = await new GhVcsProvider(bin).prInfo({ repo: "Owner/Repo", number: 7 });
      expect(info).not.toHaveProperty("head_repo");
      expect(info).not.toHaveProperty("is_draft");
      expect(info).not.toHaveProperty("state");
      expect(JSON.parse(await readFile(log, "utf8")).args.at(-1)).toBe(
        "number,baseRefName,baseRefOid,headRefName,headRefOid,author,headRepository,headRepositoryOwner,isCrossRepository,isDraft,state",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("maps draft metadata from a direct PR lookup", async () => {
    const { dir, bin } = await fakeGh("draft-view");
    try {
      const info = await new GhVcsProvider(bin).prInfo({ repo: "o/r", number: 7 });
      expect(info.is_draft).toBe(true);
      expect(info.state).toBe("CLOSED");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("lists open PRs with author", async () => {
    const { dir, bin, log } = await fakeGh("list");
    try {
      const list = await new GhVcsProvider(bin).listOpenPrs("o/r", "me");
      expect(list).toEqual([
        expect.objectContaining({ head_repo: "o/r", is_cross_repository: false, is_draft: false }),
        expect.objectContaining({ head_repo: "alice/fork", is_cross_repository: true, is_draft: true }),
      ]);
      expect(JSON.parse(await readFile(log, "utf8")).args).toEqual([
        "pr",
        "list",
        "--state",
        "open",
        "--repo",
        "o/r",
        "--json",
        "number,baseRefName,baseRefOid,headRefName,headRefOid,author,headRepository,headRepositoryOwner,isCrossRepository,isDraft,state",
        "--author",
        "me",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("checkout runs in repo cwd with sanitized auth env", async () => {
    const { dir, bin, log } = await fakeGh("checkout");
    const oldGit = Bun.env.GIT_DIR;
    const oldGh = Bun.env.GH_TOKEN;
    Bun.env.GIT_DIR = "bad";
    Bun.env.GH_TOKEN = "ok";
    try {
      await new GhVcsProvider(bin).checkoutWorktree(
        { repo: "Owner/Repo.Name", number: 3 },
        join(dir, "wt"),
        dir,
      );
      const entry = JSON.parse(await readFile(log, "utf8"));
      expect(await realpath(entry.cwd)).toBe(await realpath(dir));
      expect(entry.args).toEqual([
        "pr",
        "checkout",
        "3",
        "--repo",
        "owner/repo.name",
        "--detach",
        "--worktree",
        join(dir, "wt"),
      ]);
      expect(entry.gitDir).toBeUndefined();
      expect(entry.ghToken).toBe("ok");
    } finally {
      if (oldGit === undefined) Reflect.deleteProperty(process.env, "GIT_DIR");
      else Bun.env.GIT_DIR = oldGit;
      if (oldGh === undefined) Reflect.deleteProperty(process.env, "GH_TOKEN");
      else Bun.env.GH_TOKEN = oldGh;
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("checkout timeout reaps an owned group after its leader exits", async () => {
    const { dir, bin, log } = await fakeGh("tree-hang");
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => unhandled.push(error);
    process.on("unhandledRejection", onUnhandled);
    let passed = false;
    try {
      const started = Date.now();
      const checkout = new GhVcsProvider(bin, { timeoutMs: 2_000 }).checkoutWorktree(
        { repo: "o/r", number: 1 },
        join(dir, "wt"),
        dir,
      );
      void checkout.catch(() => undefined);
      await Promise.all([
        ready(`${log}.ready`),
        ready(`${log}.retained.ready`),
        ready(`${log}.closed.ready`),
      ]);
      await expect(checkout).rejects.toThrow(/timed out/);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(await readFile(`${log}.leader`, "utf8")).toBe("term");
      await exited(`${log}.retained`);
      await exited(`${log}.closed`);
      if (process.platform !== "win32") await groupExited(`${log}.group`);
      expect(await pid(`${log}.retained`)).toBeGreaterThan(0);
      expect(await pid(`${log}.closed`)).toBeGreaterThan(0);
      await Bun.sleep(20);
      expect(unhandled).toEqual([]);
      passed = true;
    } finally {
      process.off("unhandledRejection", onUnhandled);
      if (!passed) await terminateTree(log);
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
describe("preparePrInput", () => {
  test("creates exact PR worktree, supports incremental fallback, and cleanup", async () => {
    const repo = await localRepo();
    try {
      await git(repo, ["remote", "add", "origin", "git@github.com:O/r.name.git"]);
      await writeFile(join(repo, "old name.ts"), "old\n");
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "base2"]);
      const base = await gitOut(repo, ["rev-parse", "HEAD"]);
      await writeFile(join(repo, "main-only.ts"), "main\n");
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "advanced-base"]);
      const advancedBase = await gitOut(repo, ["rev-parse", "HEAD"]);
      await git(repo, ["checkout", "-b", "feature", base]);
      await git(repo, ["mv", "old name.ts", "new ü.ts"]);
      await writeFile(join(repo, "new ü.ts"), "new\n");
      await Bun.write(join(repo, "bin.dat"), new Uint8Array([0, 1, 255]));
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "pr"]);
      const head = await gitOut(repo, ["rev-parse", "HEAD"]);
      await git(repo, ["checkout", "main"]);
      const ghf = await fakeCheckoutGh(repo, advancedBase.toUpperCase(), head.toUpperCase());
      try {
        const input = await preparePrInput(
          repo,
          { repo: "o/r.name", number: 2 },
          new GhVcsProvider(ghf.bin),
          {
            incrementalFrom: base,
            reviewedBaseSha: base,
          },
        );
        expect(input.scope).toBe("incremental");
        expect(input.head_sha).toBe(head);
        expect(input.base_sha).toBe(base);
        expect(input.changed_files).toEqual(["bin.dat", "new ü.ts", "old name.ts"]);
        expect(input.scoped_files).toEqual(["bin.dat", "new ü.ts", "old name.ts"]);
        const reader = input.base_tree_reader;
        if (!reader || !input.prepared_changes) throw new Error("missing prepared documentation input");
        expect(input.prepared_changes.flatMap((change) => [change.oldPath, change.newPath])).toEqual(
          expect.arrayContaining(["old name.ts", "new ü.ts"]),
        );
        const baseBlob = await reader.read("old name.ts", { maxBytes: 10, deadlineMs: 1_000 });
        expect(baseBlob?.kind === "blob" && new TextDecoder().decode(baseBlob.bytes)).toBe("old\n");
        expect(await readFile(join(input.cwd, "new ü.ts"), "utf8")).toBe("new\n");
        expect(input.hunks.length).toBeGreaterThan(0);
        expect(input.scope_reason).toBe("prior head available");
        expect(input.head_tree_oid).toMatch(/^[0-9a-f]{40}$/);
        expect([...(input.head_blobs?.keys() ?? [])]).toEqual(["bin.dat", "new ü.ts"]);
        await input.cleanup();
        await input.cleanup();
        await expect(readFile(join(input.cwd, "new ü.ts"))).rejects.toMatchObject({ code: "ENOENT" });
        const fallback = await preparePrInput(
          repo,
          { repo: "o/r.name", number: 2 },
          new GhVcsProvider(ghf.bin),
          {
            incrementalFrom: "c".repeat(40),
          },
        );
        expect(fallback.scope).toBe("full");
        await fallback.cleanup();
      } finally {
        await rm(ghf.dir, { recursive: true, force: true });
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 20_000);
  test("missing base object fetches exact sha for merge-base", async () => {
    const repo = await localRepo();
    try {
      await git(repo, ["remote", "add", "origin", "https://github.com/o/r.git"]);
      await git(repo, ["checkout", "-b", "feature"]);
      await writeFile(join(repo, "f.ts"), "f\n");
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "feature"]);
      const head = await gitOut(repo, ["rev-parse", "HEAD"]);
      await git(repo, ["checkout", "main"]);
      await writeFile(join(repo, "m.ts"), "m\n");
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "main"]);
      const base = await gitOut(repo, ["rev-parse", "HEAD"]);
      const ghf = await fakeCheckoutGh(repo, base, head, "clone");
      try {
        const input = await preparePrInput(repo, { repo: "o/r", number: 2 }, new GhVcsProvider(ghf.bin));
        expect(input.base_sha).toBe(await gitOut(repo, ["merge-base", base, head]));
        await input.cleanup();
      } finally {
        await rm(ghf.dir, { recursive: true, force: true });
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 20_000);
  test("rejects wrong base repo and head mismatch", async () => {
    const repo = await localRepo();
    try {
      await git(repo, ["remote", "add", "origin", "https://github.com/o/r.git"]);
      const actual = await gitOut(repo, ["rev-parse", "HEAD"]);
      const ghf = await fakeCheckoutGh(repo, actual, "b".repeat(40), actual);
      try {
        await expect(
          preparePrInput(repo, { repo: "x/y", number: 1 }, new GhVcsProvider(ghf.bin)),
        ).rejects.toThrow(/does not match/);
        await expect(
          preparePrInput(repo, { repo: "o/r", number: 1 }, new GhVcsProvider(ghf.bin)),
        ).rejects.toThrow(/HEAD mismatch/);
      } finally {
        await rm(ghf.dir, { recursive: true, force: true });
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 20_000);
  test("rejects non-GitHub origin before checkout", async () => {
    const repo = await localRepo();
    const ghf = await fakeGh("view-diff");
    try {
      await git(repo, ["remote", "add", "origin", "https://example.com/o/r.git"]);
      await expect(
        preparePrInput(repo, { repo: "o/r", number: 1 }, new GhVcsProvider(ghf.bin)),
      ).rejects.toThrow(/unsupported GitHub origin/);
      await expect(readFile(ghf.log, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(ghf.dir, { recursive: true, force: true });
    }
  }, 20_000);
  test("branch fetch cannot substitute mismatched base sha", async () => {
    const repo = await localRepo();
    try {
      await git(repo, ["remote", "add", "origin", "https://github.com/o/r.git"]);
      await git(repo, ["checkout", "-b", "feature"]);
      await writeFile(join(repo, "f.ts"), "f\n");
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "feature"]);
      const head = await gitOut(repo, ["rev-parse", "HEAD"]);
      await git(repo, ["checkout", "main"]);
      await writeFile(join(repo, "main.ts"), "m\n");
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "main"]);
      const ghf = await fakeCheckoutGh(repo, "c".repeat(40), head, "clone");
      try {
        await expect(
          preparePrInput(repo, { repo: "o/r", number: 2 }, new GhVcsProvider(ghf.bin)),
        ).rejects.toThrow(/missing required base commit/);
      } finally {
        await rm(ghf.dir, { recursive: true, force: true });
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 20_000);
  test("fetch timeout is bounded", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-git-timeout-"));
    const oldPath = Bun.env.PATH;
    await writeFile(join(dir, "git"), "#!/usr/bin/env bun\nsetTimeout(() => {}, 60_000);\n");
    await Bun.$`chmod +x ${join(dir, "git")}`;
    Bun.env.PATH = `${dir}:${oldPath ?? ""}`;
    try {
      await expect(
        sharedGit(dir, ["fetch", "--no-tags", "--quiet", "origin", "main"], undefined, true, 50),
      ).rejects.toThrow(/timed out/);
    } finally {
      Bun.env.PATH = oldPath;
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("cleanup ignores sibling path", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-root-"));
    const sibling = `${root}-sibling`;
    await writeFile(sibling, "keep");
    try {
      await cleanupWorktree(root, sibling, root);
      expect(await readFile(sibling, "utf8")).toBe("keep");
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(sibling, { force: true });
    }
  });
});

describe("preparePrInput rewrite-safe scope matrix", () => {
  for (const mode of ["tree", "ref", "blobs"] as const) {
    for (const fresh of [true, false]) {
      test(`reopens empty ${mode} scope for ${fresh ? "fresh" : "stronger profile"}`, async () => {
        const fixture = await scopeRepo();
        try {
          const tree = await gitOut(fixture.repo, ["rev-parse", `${fixture.head}^{tree}`]);
          const input = await prepared(fixture.repo, fixture.base, fixture.head, {
            incrementalFrom: mode === "ref" ? fixture.head : "d".repeat(40),
            reviewedBaseSha: fixture.base,
            ...(mode === "tree" ? { reviewedTreeOid: tree } : {}),
            ...(mode === "blobs"
              ? { reviewedBlobs: new Map([["b.ts", await blob(fixture.repo, fixture.head, "b.ts")]]) }
              : {}),
            fresh,
            requestedProfile: fresh ? "standard" : "deep",
            reviewedProfile: "standard",
          });
          try {
            expect(input.scope).toBe("full");
            expect(input.scope_reason).toBe(
              fresh
                ? "re-review requested with --fresh"
                : "profile deep stronger than last reviewed standard",
            );
            expect(input.hunks.map((hunk) => hunk.file)).toEqual(["b.ts"]);
          } finally {
            await input.cleanup();
          }
        } finally {
          await rm(fixture.repo, { recursive: true, force: true });
        }
      }, 20_000);
    }
  }

  test("uses a legacy prior head when reviewed base evidence is absent", async () => {
    const fixture = await scopeRepo();
    try {
      const input = await prepared(fixture.repo, fixture.base, fixture.head, {
        incrementalFrom: fixture.base,
      });
      expect(input.scope).toBe("incremental");
      expect(input.scope_reason).toBe("tree diff, history rewritten");
      expect(input.hunks.map((hunk) => hunk.file)).toEqual(["b.ts"]);
      await input.cleanup();
    } finally {
      await rm(fixture.repo, { recursive: true, force: true });
    }
  }, 20_000);

  test("uses empty files scope for an identical-tree rewrite and captures exact current evidence", async () => {
    const fixture = await scopeRepo();
    try {
      const tree = await gitOut(fixture.repo, ["rev-parse", `${fixture.head}^{tree}`]);
      const input = await prepared(fixture.repo, fixture.base, fixture.head, {
        incrementalFrom: "d".repeat(40),
        reviewedBaseSha: fixture.base,
        reviewedTreeOid: tree,
      });
      expect(input.scope).toBe("incremental");
      expect(input.scope_reason).toBe("unchanged rewrite");
      expect(input.scoped_files).toEqual([]);
      expect(input.hunks).toEqual([]);
      expect(classifyDeltaHunks(input.hunks, []).hunks).toEqual([]);
      expect(input.head_tree_oid).toBe(tree);
      expect(input.head_blobs).toEqual(new Map([["b.ts", await blob(fixture.repo, fixture.head, "b.ts")]]));
      await input.cleanup();
    } finally {
      await rm(fixture.repo, { recursive: true, force: true });
    }
  }, 20_000);

  test("uses ref scope from a non-ancestor prior commit and retains only current PR added lines", async () => {
    const fixture = await scopeRepo({ split: true });
    try {
      if (!fixture.prior) throw new Error("missing prior fixture");
      const input = await prepared(fixture.repo, fixture.base, fixture.head, {
        incrementalFrom: fixture.prior,
        reviewedBaseSha: fixture.base,
      });
      expect(input.scope_reason).toBe("prior head available");
      expect(input.hunks.map((hunk) => hunk.file)).toEqual(["b.ts"]);
      expect(input.hunks[0]?.added_lines).toEqual([1]);
      expect(input.delta_hunks?.map((hunk) => hunk.file)).toContain("prior.ts");
      await input.cleanup();
    } finally {
      await rm(fixture.repo, { recursive: true, force: true });
    }
  }, 20_000);

  test("uses blob files scope after prior object loss, including rename identity and no pure-rename hunk", async () => {
    const fixture = await scopeRepo({ rename: true });
    try {
      const input = await prepared(fixture.repo, fixture.base, fixture.head, {
        incrementalFrom: "e".repeat(40),
        reviewedBaseSha: fixture.base,
        reviewedBlobs: new Map([["a.ts", await blob(fixture.repo, fixture.base, "a.ts")]]),
      });
      expect(input.scope_reason).toBe("prior head unavailable; compared blobs");
      expect(input.changed_files).toEqual(["a.ts", "b.ts"]);
      expect(input.scoped_files).toEqual(expect.arrayContaining(["a.ts", "b.ts"]));
      expect(input.hunks).toEqual([]);
      expect(input.head_blobs).toEqual(new Map([["b.ts", await blob(fixture.repo, fixture.head, "b.ts")]]));
      await input.cleanup();
    } finally {
      await rm(fixture.repo, { recursive: true, force: true });
    }
  }, 20_000);

  test("uses changed blob files only when prior object is absent", async () => {
    const fixture = await scopeRepo();
    try {
      const prior = new Map([
        ["a.ts", await blob(fixture.repo, fixture.base, "a.ts")],
        ["b.ts", await blob(fixture.repo, fixture.base, "b.ts")],
      ]);
      const files = await prepared(fixture.repo, fixture.base, fixture.head, {
        incrementalFrom: "f".repeat(40),
        reviewedBaseSha: fixture.base,
        reviewedBlobs: prior,
      });
      expect(files.scope_reason).toBe("prior head unavailable; compared blobs");
      expect(files.hunks.map((hunk) => hunk.file)).toEqual(["b.ts"]);
      expect(files.delta_hunks?.map((hunk) => hunk.file)).toEqual(["b.ts"]);
      await files.cleanup();
    } finally {
      await rm(fixture.repo, { recursive: true, force: true });
    }
  }, 20_000);

  test("forces full scope without usable reviewed blob evidence", async () => {
    const fixture = await scopeRepo();
    try {
      const missing = await prepared(fixture.repo, fixture.base, fixture.head, {
        incrementalFrom: "f".repeat(40),
        reviewedBaseSha: fixture.base,
        reviewedBlobs: null,
      });
      expect(missing.scope).toBe("full");
      expect(missing.scope_reason).toBe("reviewed blob evidence unavailable");
      await missing.cleanup();
    } finally {
      await rm(fixture.repo, { recursive: true, force: true });
    }
  }, 20_000);

  test("keeps unreadable reviewed blobs substantive", async () => {
    const fixture = await scopeRepo();
    try {
      const input = await prepared(fixture.repo, fixture.base, fixture.head, {
        incrementalFrom: "f".repeat(40),
        reviewedBaseSha: fixture.base,
        reviewedBlobs: new Map([["b.ts", "d".repeat(40)]]),
      });
      expect(input.delta_unverifiable_files).toEqual(new Set(["b.ts"]));
      const [hunk] = input.hunks;
      expect(hunk).toBeDefined();
      if (!hunk) throw new Error("missing scoped hunk");
      expect(
        classifyScopedDeltaHunks(
          input.hunks,
          input.delta_hunks ?? [],
          [],
          input.delta_unverifiable_files,
        ).classes.get(hunk),
      ).toBe("substantive");
      await input.cleanup();
    } finally {
      await rm(fixture.repo, { recursive: true, force: true });
    }
  }, 20_000);

  test("keeps a deleted prior blob path in scope after prior object loss", async () => {
    const fixture = await scopeRepo();
    try {
      await git(fixture.repo, ["checkout", "feature"]);
      await git(fixture.repo, ["rm", "a.ts"]);
      await git(fixture.repo, ["commit", "-m", "delete a"]);
      const head = await gitOut(fixture.repo, ["rev-parse", "HEAD"]);
      await git(fixture.repo, ["checkout", "main"]);
      const input = await prepared(fixture.repo, fixture.base, head, {
        incrementalFrom: "f".repeat(40),
        reviewedBaseSha: fixture.base,
        reviewedBlobs: new Map([
          ["a.ts", await blob(fixture.repo, fixture.base, "a.ts")],
          ["b.ts", await blob(fixture.repo, fixture.base, "b.ts")],
        ]),
      });
      expect(input.scope_reason).toBe("prior head unavailable; compared blobs");
      expect(input.hunks.map((hunk) => hunk.file)).toEqual(["a.ts", "b.ts"]);
      await input.cleanup();
    } finally {
      await rm(fixture.repo, { recursive: true, force: true });
    }
  }, 20_000);

  test("falls back to full when a pruned prior head lacks reviewed-base evidence", async () => {
    const fixture = await scopeRepo({ movedBase: true });
    try {
      if (!fixture.targetBase) throw new Error("missing moved base fixture");
      const input = await prepared(fixture.repo, fixture.targetBase, fixture.head, {
        incrementalFrom: "f".repeat(40),
        reviewedBlobs: new Map([["b.ts", await blob(fixture.repo, fixture.head, "b.ts")]]),
      });
      expect(input.scope).toBe("full");
      expect(input.scope_reason).toBe("reviewed merge base unavailable, prior head missing");
      await input.cleanup();
    } finally {
      await rm(fixture.repo, { recursive: true, force: true });
    }
  }, 20_000);

  test("uses a prior-head tree diff after reviewed base moves", async () => {
    const fixture = await scopeRepo({ movedBase: true });
    try {
      if (!fixture.targetBase) throw new Error("missing moved base fixture");
      const input = await prepared(fixture.repo, fixture.targetBase, fixture.head, {
        incrementalFrom: fixture.base,
        reviewedBaseSha: fixture.targetBase,
      });
      expect(input.base_sha).not.toBe(fixture.targetBase);
      expect(input.scope).toBe("incremental");
      expect(input.scope_reason).toBe("tree diff, history rewritten");
      expect(input.hunks.map((hunk) => hunk.file)).toEqual(["b.ts"]);
      await input.cleanup();
    } finally {
      await rm(fixture.repo, { recursive: true, force: true });
    }
  }, 20_000);

  test("does not require reviewed tree for safe ref scope", async () => {
    const fixture = await scopeRepo();
    try {
      const input = await prepared(fixture.repo, fixture.base, fixture.head, {
        incrementalFrom: fixture.base,
        reviewedBaseSha: fixture.base,
      });
      expect(input.scope_reason).toBe("prior head available");
      await input.cleanup();
    } finally {
      await rm(fixture.repo, { recursive: true, force: true });
    }
  }, 20_000);

  test("cleans failed checkout worktrees on HEAD mismatch", async () => {
    const fixture = await scopeRepo();
    try {
      const ghf = await fakeCheckoutGh(fixture.repo, fixture.base, "0".repeat(40), fixture.head);
      try {
        await expect(
          preparePrInput(fixture.repo, { repo: "o/r", number: 2 }, new GhVcsProvider(ghf.bin)),
        ).rejects.toThrow(/HEAD mismatch/);
        expect(await gitOut(fixture.repo, ["worktree", "list", "--porcelain"])).not.toContain("revu-pr-");
      } finally {
        await rm(ghf.dir, { recursive: true, force: true });
      }
    } finally {
      await rm(fixture.repo, { recursive: true, force: true });
    }
  }, 20_000);

  test("preserves preparation failure when cleanup also fails", async () => {
    const repo = await localRepo();
    const errors: string[] = [];
    const originalError = console.error;
    try {
      await git(repo, ["remote", "add", "origin", "https://github.com/o/r.git"]);
      const head = await gitOut(repo, ["rev-parse", "HEAD"]);
      const ghf = await fakeCheckoutGh(repo, head, head, head, true);
      console.error = (...args: unknown[]) => errors.push(args.join(" "));
      try {
        await expect(
          preparePrInput(repo, { repo: "o/r", number: 2 }, new GhVcsProvider(ghf.bin)),
        ).rejects.toThrow("git rev-parse --verify HEAD failed");
        const cwd = await readFile(ghf.pathLog, "utf8");
        expect(await Bun.file(cwd).exists()).toBe(false);
        expect(errors.join("\n")).toContain("worktree cleanup failed: git worktree list --porcelain failed");
      } finally {
        console.error = originalError;
        await rm(ghf.dir, { recursive: true, force: true });
      }
    } finally {
      console.error = originalError;
      await rm(repo, { recursive: true, force: true });
    }
  }, 20_000);
});
async function fakeGh(mode: string) {
  const dir = await mkdtemp(join(tmpdir(), "revu-gh-"));
  const bin = join(dir, "gh");
  const log = join(dir, "args");
  await writeFile(
    bin,
    `#!/usr/bin/env bun
const log=${JSON.stringify(log)};
const entry={args:Bun.argv.slice(2),cwd:process.cwd(),gitDir:process.env.GIT_DIR,ghToken:process.env.GH_TOKEN};
await Bun.write(log, JSON.stringify(entry), { createPath: true });
const mode=${JSON.stringify(mode)}; const meta=${JSON.stringify(meta())};
if (mode === "draft-view") { meta.isDraft = true; meta.state = "CLOSED"; }
if (mode==="bad") { console.error("bad"); process.exit(2); }
if (mode==="checkout") process.exit(0);
if (mode==="hang") { setTimeout(() => {}, 60_000); }
if (mode==="tree-hang") { const fs=require("node:fs"); const child=(name,stdio)=>{ const p=require("node:child_process").spawn(process.execPath,["-e","const fs=require('node:fs'); fs.writeFileSync(process.env.REVU_LOG + '.' + process.env.REVU_NAME + '.ready','ok'); process.on('SIGTERM',()=>{}); setInterval(() => {}, 1000)"],{stdio,env:{...process.env,REVU_LOG:log,REVU_NAME:name}}); fs.writeFileSync(log + "." + name,String(p.pid)); }; child("retained",["ignore","inherit","inherit"]); child("closed","ignore"); fs.writeFileSync(log + ".group",String(process.pid)); fs.writeFileSync(log + ".ready","ok"); process.on("SIGTERM",()=>{ fs.writeFileSync(log + ".leader","term"); process.exit(0); }); setInterval(() => {}, 60_000); }
if (Bun.argv.includes("--version") || Bun.argv.includes("auth")) process.exit(0);
if (Bun.argv.includes("list")) console.log(JSON.stringify([{ ...meta, isDraft: false, headRepository: { name: "r", owner: { login: "o" } }, headRepositoryOwner: { login: "o" }, isCrossRepository: false }, { ...meta, isDraft: true, headRepository: { name: "fork", owner: { login: "alice" } }, headRepositoryOwner: { login: "alice" }, isCrossRepository: true }]));
else if (Bun.argv.includes("view")) console.log(JSON.stringify(meta));
else if (Bun.argv.includes("diff")) process.stdout.write("diff --git a/a.ts b/a.ts\\n--- a/a.ts\\n+++ b/a.ts\\n@@ -1 +1 @@\\n-x\\n+y\\n\\n");
`,
  );
  await Bun.$`chmod +x ${bin}`;
  return { dir, bin, log };
}

async function pid(path: string) {
  const value = Number((await readFile(path, "utf8")).trim());
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`invalid fixture pid: ${path}`);
  return value;
}

function absent(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ESRCH";
}

async function ready(path: string) {
  for (let i = 0; i < 100; i++) {
    try {
      await readFile(path, "utf8");
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await Bun.sleep(10);
  }
  throw new Error("fixture did not become ready");
}

async function exited(path: string) {
  const value = await pid(path);
  for (let i = 0; i < 25; i++) {
    await Bun.sleep(10);
    try {
      process.kill(value, 0);
    } catch (error) {
      if (absent(error)) return;
      throw error;
    }
  }
  throw new Error("fixture descendant did not exit");
}

async function groupExited(path: string) {
  const value = await pid(path);
  for (let i = 0; i < 25; i++) {
    await Bun.sleep(10);
    try {
      process.kill(-value, 0);
    } catch (error) {
      if (absent(error)) return;
      throw error;
    }
  }
  throw new Error("fixture process group did not exit");
}

async function terminateTree(log: string) {
  try {
    if (process.platform === "win32") {
      process.kill(await pid(`${log}.retained`), "SIGKILL");
      process.kill(await pid(`${log}.closed`), "SIGKILL");
    } else process.kill(-(await pid(`${log}.group`)), "SIGKILL");
  } catch (error) {
    if (absent(error) || (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (process.platform === "win32") await Promise.all([exited(`${log}.retained`), exited(`${log}.closed`)]);
  else await groupExited(`${log}.group`);
}
async function fakeCheckoutGh(src: string, base: string, head: string, checkout = head, breakRepo = false) {
  const dir = await mkdtemp(join(tmpdir(), "revu-gh-"));
  const pathLog = join(dir, "worktree");
  const bin = join(dir, "gh");
  await writeFile(
    bin,
    `#!/usr/bin/env bun
const src=${JSON.stringify(src)}; const base=${JSON.stringify(base)}; const head=${JSON.stringify(head)}; const checkout=${JSON.stringify(checkout)}; const breakRepo=${JSON.stringify(breakRepo)}; const pathLog=${JSON.stringify(join(dir, "worktree"))}; const meta={ number: 2, baseRefName: "main", baseRefOid: base, headRefName: "feature", headRefOid: head, author: { login: "me" } };
if (Bun.argv.includes("view")) console.log(JSON.stringify(meta));
else if (Bun.argv.includes("diff")) { const p=Bun.spawnSync(["git", "-C", src, "-c", "core.quotePath=false", "diff", "--find-renames", base, head]); process.stdout.write(p.stdout); }
else if (Bun.argv.includes("checkout")) { const path=Bun.argv.at(-1); const cmd=checkout==="clone" ? ["git", "clone", "--no-local", "--quiet", "--single-branch", "--branch", "feature", src, path] : ["git", "-C", src, "worktree", "add", "--detach", path, checkout]; const p=Bun.spawnSync(cmd); if (breakRepo) { await Bun.write(pathLog, path); await (await import("node:fs/promises")).rm(src + "/.git", { recursive: true, force: true }); } process.exit(p.exitCode); }
`,
  );
  await Bun.$`chmod +x ${bin}`;
  return { dir, bin, pathLog };
}
async function localRepo() {
  const dir = await mkdtemp(join(tmpdir(), "revu-prrepo-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@example.com"]);
  await git(dir, ["config", "user.name", "A"]);
  await writeFile(join(dir, "a.ts"), "one\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "init"]);
  return dir;
}
const git = (cwd: string, args: string[]) => checkedGit(cwd, args, 10_000);
const gitOut = git;

async function scopeRepo(options: { split?: boolean; rename?: boolean; movedBase?: boolean } = {}) {
  const repo = await localRepo();
  await git(repo, ["remote", "add", "origin", "https://github.com/o/r.git"]);
  const base = await gitOut(repo, ["rev-parse", "HEAD"]);
  await git(repo, ["checkout", "-b", "feature"]);
  if (options.rename) {
    await git(repo, ["mv", "a.ts", "b.ts"]);
  } else {
    await writeFile(join(repo, "b.ts"), "base\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "base b"]);
  }
  const branchBase = options.rename ? base : await gitOut(repo, ["rev-parse", "HEAD"]);
  if (options.rename) await git(repo, ["commit", "-m", "rename"]);
  else if (options.split) {
    await writeFile(join(repo, "a.ts"), "changed\n");
    await git(repo, ["commit", "-am", "first pr change"]);
  }
  let prior: string | undefined;
  if (options.split) {
    const common = await gitOut(repo, ["rev-parse", "HEAD"]);
    await git(repo, ["checkout", "-b", "prior", common]);
    await writeFile(join(repo, "prior.ts"), "prior\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "prior"]);
    prior = await gitOut(repo, ["rev-parse", "HEAD"]);
    await git(repo, ["checkout", "feature"]);
  }
  if (!options.rename) {
    await writeFile(join(repo, "b.ts"), "feature\n");
    await git(repo, ["commit", "-am", "second pr change"]);
  }
  const head = await gitOut(repo, ["rev-parse", "HEAD"]);
  await git(repo, ["checkout", "main"]);
  let targetBase: string | undefined;
  if (options.movedBase) {
    await writeFile(join(repo, "main.ts"), "main\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "main moved"]);
    targetBase = await gitOut(repo, ["rev-parse", "HEAD"]);
  }
  return { repo, base: branchBase, head, prior, targetBase };
}

async function prepared(
  repo: string,
  base: string,
  head: string,
  opts: Parameters<typeof preparePrInput>[3],
) {
  const ghf = await fakeCheckoutGh(repo, base, head);
  const input = await preparePrInput(repo, { repo: "o/r", number: 2 }, new GhVcsProvider(ghf.bin), opts);
  const cleanup = input.cleanup;
  input.cleanup = async () => {
    await cleanup();
    await rm(ghf.dir, { recursive: true, force: true });
  };
  return input;
}

function blob(repo: string, ref: string, path: string) {
  return gitOut(repo, ["rev-parse", `${ref}:${path}`]);
}
