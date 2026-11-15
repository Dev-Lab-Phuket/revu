import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GhVcsProvider } from "../src/vcs/gh.ts";
import { isRefConflictError } from "../src/vcs/provider.ts";

const sha = "a".repeat(40);

describe("GhVcsProvider GitHub App auth transport", () => {
  test("constructor compatibility and gh mode preserves inherited env", async () => {
    const oldGh = Bun.env.GH_TOKEN;
    const oldGithub = Bun.env.GITHUB_TOKEN;
    const oldContext7 = Bun.env.CONTEXT7_API_KEY;
    const oldHost = Bun.env.GH_HOST;
    const oldConfig = Bun.env.GH_CONFIG_DIR;
    Bun.env.GH_TOKEN = "user-gh";
    Bun.env.CONTEXT7_API_KEY = "context7-test-sentinel";
    Bun.env.GITHUB_TOKEN = "user-github";
    Bun.env.GH_HOST = "github.example";
    Bun.env.GH_CONFIG_DIR = "/tmp/revu-gh-config";
    const { dir, bin, log } = await fakeGh([{ ok: true }]);
    try {
      await new GhVcsProvider(bin).checkRunAnnotations("o/r", sha, "ci");
      expect((await callsFrom(log))[0]).toMatchObject({
        gh: "user-gh",
        github: "user-github",
        host: "github.example",
        config: "/tmp/revu-gh-config",
      });
      expect((await callsFrom(log))[0]?.context7).toBeUndefined();
    } finally {
      if (oldGh === undefined) Bun.env.GH_TOKEN = undefined;
      else Bun.env.GH_TOKEN = oldGh;
      if (oldGithub === undefined) Bun.env.GITHUB_TOKEN = undefined;
      else Bun.env.GITHUB_TOKEN = oldGithub;
      if (oldHost === undefined) Bun.env.GH_HOST = undefined;
      else Bun.env.GH_HOST = oldHost;
      if (oldConfig === undefined) Bun.env.GH_CONFIG_DIR = undefined;
      else Bun.env.GH_CONFIG_DIR = oldConfig;
      if (oldContext7 === undefined) Bun.env.CONTEXT7_API_KEY = undefined;
      else Bun.env.CONTEXT7_API_KEY = oldContext7;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("app mode ignores hostile gh routing env and injects auth tokens", async () => {
    const oldGh = Bun.env.GH_TOKEN;
    const oldGithub = Bun.env.GITHUB_TOKEN;
    const oldContext7 = Bun.env.CONTEXT7_API_KEY;
    const oldHost = Bun.env.GH_HOST;
    const oldConfig = Bun.env.GH_CONFIG_DIR;
    Bun.env.GH_TOKEN = "old-gh";
    Bun.env.GITHUB_TOKEN = "old-github";
    Bun.env.CONTEXT7_API_KEY = "context7-test-sentinel";
    Bun.env.GH_HOST = "hostile.example";
    Bun.env.GH_CONFIG_DIR = "/tmp/revu-hostile-gh-config";
    const repos: string[] = [];
    const emptyThreads = {
      data: {
        repository: {
          pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
        },
      },
    };
    const { dir, bin, log } = await fakeGh([
      { check_runs: [] },
      emptyThreads,
      { workflow_runs: [{ id: 1, head_sha: sha }] },
      "downloaded",
    ]);
    try {
      const gh = new GhVcsProvider(bin, {
        tokenForRepo: async (repo) => {
          repos.push(repo);
          return `app-${repo}`;
        },
      });
      await gh.checkRunAnnotations("Owner/Repo", sha, "ci");
      await gh.listThreads({ repo: "Owner/Repo", number: 1 });
      expect(await gh.downloadArtifact("Owner/Repo", sha, "artifact", dir)).toBe("ok");
      const calls = await callsFrom(log);
      expect(calls.map((call) => call.gh)).toEqual([
        "app-owner/repo",
        "app-owner/repo",
        "app-owner/repo",
        "app-owner/repo",
      ]);
      expect(calls.map((call) => call.github)).toEqual(calls.map((call) => call.gh));
      expect(calls.every((call) => call.context7 === undefined)).toBe(true);
      expect(calls.every((call) => call.host === undefined && call.config === undefined)).toBe(true);
      expect(repos).toEqual(["owner/repo", "owner/repo", "owner/repo", "owner/repo"]);
      expect(calls[1]?.args).toEqual(["api", "graphql", "--input", "-"]);
      expect(calls[3]?.args).toEqual([
        "run",
        "download",
        "1",
        "-R",
        "owner/repo",
        "-n",
        "artifact",
        "-D",
        dir,
      ]);
    } finally {
      if (oldGh === undefined) Bun.env.GH_TOKEN = undefined;
      else Bun.env.GH_TOKEN = oldGh;
      if (oldGithub === undefined) Bun.env.GITHUB_TOKEN = undefined;
      else Bun.env.GITHUB_TOKEN = oldGithub;
      if (oldHost === undefined) Bun.env.GH_HOST = undefined;
      else Bun.env.GH_HOST = oldHost;
      if (oldConfig === undefined) Bun.env.GH_CONFIG_DIR = undefined;
      else Bun.env.GH_CONFIG_DIR = oldConfig;
      if (oldContext7 === undefined) Bun.env.CONTEXT7_API_KEY = undefined;
      else Bun.env.CONTEXT7_API_KEY = oldContext7;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("app token routes Git Data, refs, and compare without ref mutation methods", async () => {
    const parent = "b".repeat(40);
    const commit = "c".repeat(40);
    const tree = "d".repeat(40);
    const nextTree = "e".repeat(40);
    const blob = "ce013625030ba8dba906f756967f9e9ca394464a";
    const author = {
      name: "Revu",
      email: "revu[bot]@users.noreply.github.com",
      date: "2026-09-22T00:00:00Z",
    };
    const { dir, bin, log } = await fakeGh([
      { sha: parent, tree: { sha: tree } },
      { sha: blob },
      { sha: nextTree },
      {
        sha: commit,
        tree: { sha: nextTree },
        parents: [{ sha: parent }],
        author,
        committer: author,
        verification: { reason: "unsigned" },
      },
      { ref: "refs/heads/created", object: { sha: parent } },
      { error: "HTTP 409 already exists" },
      { ref: "refs/heads/fix", object: { sha: parent } },
      {
        ahead_by: 1,
        total_commits: 1,
        commits: [{ sha: commit, parents: [{ sha: parent }] }],
        files: [],
      },
    ]);
    try {
      const gh = new GhVcsProvider(bin, { tokenForRepo: async (repo) => `app-${repo}` });
      await gh.createCommitFromFiles({
        repo: "Owner/Repo",
        parent_sha: parent,
        files: [{ path: "a.txt", text: "hello\n", mode: "100644" }],
        message: "fix",
        author,
      });
      await gh.createRef("Owner/Repo", "created", parent);
      await gh.createRef("Owner/Repo", "fix", parent);
      await gh.compareCommits("Owner/Repo", parent, commit);
      const calls = await callsFrom(log);
      expect(calls).toHaveLength(8);
      expect(calls.every((call) => call.gh === "app-owner/repo" && call.github === call.gh)).toBe(true);
      expect(calls.map((call) => call.args[1])).toEqual([
        `repos/owner/repo/git/commits/${parent}`,
        "repos/owner/repo/git/blobs",
        "repos/owner/repo/git/trees",
        "repos/owner/repo/git/commits",
        "repos/owner/repo/git/refs",
        "repos/owner/repo/git/refs",
        "repos/owner/repo/git/ref/heads/fix",
        `repos/owner/repo/compare/${parent}...${commit}`,
      ]);
      expect(
        calls.every((call) => ["PATCH", "DELETE", "--force"].every((arg) => !call.args.includes(arg))),
      ).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("createRef classifies an existing ref with a different SHA as conflict", async () => {
    const expected = "a".repeat(40);
    const actual = "b".repeat(40);
    const { dir, bin } = await fakeGh([
      { error: "HTTP 409 already exists" },
      { ref: "refs/heads/revu/fix/pr-409", object: { sha: actual } },
    ]);
    try {
      const error = await new GhVcsProvider(bin).createRef("owner/repo", "revu/fix/pr-409", expected).then(
        () => undefined,
        (caught) => caught,
      );
      expect(error).toBeInstanceOf(Error);
      expect(isRefConflictError(error)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("artifact download excludes workflow runs for another commit", async () => {
    const { dir, bin, log } = await fakeGh([{ workflow_runs: [{ id: 1, head_sha: "b".repeat(40) }] }]);
    try {
      expect(await new GhVcsProvider(bin).downloadArtifact("o/r", sha, "artifact", dir)).toBe("pending");
      const calls = await callsFrom(log);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.args).toEqual(["api", `repos/o/r/actions/runs?head_sha=${sha}`]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("repo-less app calls fail before spawn and currentUser uses supplied identity", async () => {
    const { dir, bin, log } = await fakeGh(["gh version", "should-not-use-user"]);
    try {
      const gh = new GhVcsProvider(bin, {
        tokenForRepo: async () => "tok",
        currentUser: async () => "revu[bot]",
      });
      expect(await gh.currentUser()).toBe("revu[bot]");
      expect(await gh.currentUser()).toBe("revu[bot]");
      await expect(gh.currentPrNumber(dir)).rejects.toThrow(/requires a repo/);
      expect((await callsFrom(log)).map((call) => call.args)).toEqual([]);
      const withRepo = new GhVcsProvider(bin, {
        defaultRepo: "Owner/Repo",
        tokenForRepo: async () => "tok",
        currentUser: "bot",
      });
      expect((await withRepo.check()).detail).toBe("gh transport ok");
      expect((await callsFrom(log))[0]?.args).toEqual(["--version"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("redacts app token from gh errors", async () => {
    const { dir, bin } = await fakeGh([{ error: "bad token secret-token" }], 2);
    try {
      const gh = new GhVcsProvider(bin, { tokenForRepo: async () => "secret-token" });
      await expect(gh.checkRunAnnotations("o/r", sha, "ci")).rejects.toThrow(/\[redacted\]/);
      await expect(gh.checkRunAnnotations("o/r", sha, "ci")).rejects.not.toThrow(/secret-token/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

async function fakeGh(responses: unknown[], exitCode = 0) {
  const dir = await mkdtemp(join(tmpdir(), "revu-gh-app-"));
  await mkdir(join(dir, "artifact"), { recursive: true });
  const responseFile = join(dir, "responses.json");
  const log = join(dir, "calls.jsonl");
  const bin = join(dir, "fake-gh.js");
  await Bun.write(responseFile, JSON.stringify(responses));
  const script = [
    "#!/usr/bin/env bun",
    "const args=Bun.argv.slice(2);",
    "const input=await Bun.stdin.text();",
    `const log=${JSON.stringify(log)};`,
    `const responseFile=${JSON.stringify(responseFile)};`,
    `const exitCode=${exitCode};`,
    'const old=await Bun.file(log).exists()?await Bun.file(log).text():"";',
    'const i=old.trim()?old.trim().split("\\n").length:0;',
    'await Bun.write(log,old+JSON.stringify({args,input,gh:Bun.env.GH_TOKEN,github:Bun.env.GITHUB_TOKEN,context7:Bun.env.CONTEXT7_API_KEY,host:Bun.env.GH_HOST,config:Bun.env.GH_CONFIG_DIR})+"\\n");',
    "const r=JSON.parse(await Bun.file(responseFile).text())[i];",
    'if((r&&typeof r==="object"&&"error" in r)||exitCode!==0){process.stderr.write(typeof r==="string"?r:typeof r==="object"&&"error" in r?String(r.error):JSON.stringify(r));process.exit(exitCode||1)}',
    'process.stdout.write(typeof r==="string"?r:JSON.stringify(r));',
  ].join("\n");
  await Bun.write(bin, script);
  await chmod(bin, 0o755);
  return { dir, bin, log };
}
async function callsFrom(path: string): Promise<
  {
    args: string[];
    input: string;
    gh?: string;
    github?: string;
    context7?: string;
    host?: string;
    config?: string;
  }[]
> {
  if (!(await Bun.file(path).exists())) return [];
  return (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
