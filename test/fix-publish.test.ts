import { describe, expect, test } from "bun:test";
import type { PreparedFixPublication } from "../src/fix/publish.ts";
import { publishPreparedFix } from "../src/fix/publish.ts";
import type { PrInfo, VcsProvider } from "../src/vcs/provider.ts";

const SHA = "a".repeat(40);
const COMMIT = "b".repeat(40);
const TREE = "c".repeat(40);
const BASE_TREE = "d".repeat(40);

function input(overrides: Partial<PreparedFixPublication> = {}): PreparedFixPublication {
  return {
    provider: fake().provider,
    snapshot: snapshot(),
    branch: "revu/fix-1",
    message: "Apply fix",
    receipt_created_at: "2026-09-22T01:02:03Z",
    parent_tree_sha: BASE_TREE,
    files: [{ path: "src/a.ts", text: "export {};", mode: "100644" }],
    diff_bytes: 10,
    limits: { max_files: 2, max_diff_bytes: 100 },
    record: () => true,
    ...overrides,
  };
}

function snapshot(overrides: Partial<PrInfo> = {}): PrInfo {
  return {
    repo: "owner/repo",
    number: 1,
    base_sha: SHA,
    head_sha: SHA,
    base_ref: "main",
    head_ref: "fix",
    author: "author",
    head_repo: "owner/repo",
    is_cross_repository: false,
    ...overrides,
  };
}

function fake(
  options: {
    snapshots?: PrInfo[];
    commit?: Partial<{ commit_sha: string; tree_sha: string; base_tree_sha: string; blob_count: number }>;
    compare?: Partial<{ ahead_by: number; total_commits: number; files: unknown[] }>;
    ref?: Partial<{ status: "created" | "exists"; sha: string }>;
  } = {},
) {
  const calls: string[] = [];
  const snapshots = options.snapshots ?? [snapshot(), snapshot()];
  let created: Parameters<NonNullable<VcsProvider["createCommitFromFiles"]>>[0] | undefined;
  const provider = {
    name: "fake",
    async prInfo() {
      calls.push("prInfo");
      return snapshots.shift() ?? snapshot();
    },
    async createCommitFromFiles(
      createOptions: Parameters<NonNullable<VcsProvider["createCommitFromFiles"]>>[0],
    ) {
      calls.push("create");
      created = createOptions;
      return {
        commit_sha: COMMIT,
        tree_sha: TREE,
        base_tree_sha: BASE_TREE,
        blob_count: createOptions.files.length,
        ...options.commit,
      };
    },
    async compareCommits(_repo: string, _parent: string, _commit: string) {
      calls.push("compare");
      return {
        ahead_by: 1,
        total_commits: 1,
        files: [{ path: "src/a.ts", status: "modified" }],
        ...options.compare,
      };
    },
    async createRef(_repo: string, _branch: string, _sha: string) {
      calls.push("ref");
      return { status: "created" as const, sha: COMMIT, ...options.ref };
    },
  } as unknown as VcsProvider;
  return {
    provider,
    calls,
    get created() {
      return created;
    },
  };
}

describe("publishPreparedFix", () => {
  test("publishes exactly one verified side branch with Revu identity", async () => {
    const fakeProvider = fake();
    const prepared = input({ provider: fakeProvider.provider });

    await expect(publishPreparedFix(prepared)).resolves.toEqual({
      branch: "revu/fix-1",
      commit_sha: COMMIT,
      tree_sha: TREE,
      ref_status: "created",
    });
    expect(fakeProvider.calls).toEqual(["prInfo", "create", "compare", "prInfo", "ref"]);
    expect(fakeProvider.created).toMatchObject({
      repo: "owner/repo",
      parent_sha: SHA,
      files: prepared.files,
      message: "Apply fix",
      author: {
        name: "Revu",
        email: "revu[bot]@users.noreply.github.com",
        date: "2026-09-22T01:02:03Z",
      },
    });
  });

  test("aborts before commit without mutating", async () => {
    const controller = new AbortController();
    controller.abort();
    const fakeProvider = fake();
    await expect(
      publishPreparedFix(input({ provider: fakeProvider.provider, signal: controller.signal })),
    ).rejects.toThrow("publication aborted");
    expect(fakeProvider.calls).toEqual([]);
  });

  test("aborts after the first checkpoint before commit creation", async () => {
    const controller = new AbortController();
    const fakeProvider = fake();
    fakeProvider.provider.prInfo = async () => {
      fakeProvider.calls.push("prInfo");
      controller.abort();
      return snapshot();
    };
    let records = 0;
    await expect(
      publishPreparedFix(
        input({ provider: fakeProvider.provider, signal: controller.signal, record: () => ++records === 1 }),
      ),
    ).rejects.toThrow("publication aborted");
    expect(records).toBe(0);
    expect(fakeProvider.calls).toEqual(["prInfo"]);
  });

  test("aborts after compare without recording or creating a ref", async () => {
    const controller = new AbortController();
    const fakeProvider = fake();
    let checks = 0;
    fakeProvider.provider.prInfo = async () => {
      fakeProvider.calls.push("prInfo");
      if (++checks === 2) controller.abort();
      return snapshot();
    };
    let records = 0;
    await expect(
      publishPreparedFix(
        input({ provider: fakeProvider.provider, signal: controller.signal, record: () => ++records === 1 }),
      ),
    ).rejects.toThrow("publication aborted");
    expect(records).toBe(0);
    expect(fakeProvider.calls).toEqual(["prInfo", "create", "compare", "prInfo"]);
  });

  test("rejects a missing receipt recorder before creating objects", async () => {
    const fakeProvider = fake();
    const prepared = input({ provider: fakeProvider.provider });
    Reflect.deleteProperty(prepared, "record");
    await expect(publishPreparedFix(prepared)).rejects.toThrow(
      "prepared fix publication capability unavailable",
    );
    expect(fakeProvider.calls).toEqual([]);
  });

  test("accepts comparison files returned in reverse API order", async () => {
    const files = [
      { path: "src/a.ts", text: "export {};", mode: "100644" as const },
      { path: "src/b.ts", text: "export {};", mode: "100644" as const },
    ];
    const fakeProvider = fake({
      compare: {
        files: [
          { path: "src/b.ts", status: "modified" },
          { path: "src/a.ts", status: "modified" },
        ],
      },
    });

    await expect(
      publishPreparedFix(input({ provider: fakeProvider.provider, files })),
    ).resolves.toMatchObject({
      commit_sha: COMMIT,
    });
  });

  test("uses plan UTF-8 byte ordering for comparison paths", async () => {
    const files = [
      { path: "src/\uE000.ts", text: "export {};", mode: "100644" as const },
      { path: "src/\u{10000}.ts", text: "export {};", mode: "100644" as const },
    ];
    const fakeProvider = fake({
      compare: {
        files: [
          { path: "src/\u{10000}.ts", status: "modified" },
          { path: "src/\uE000.ts", status: "modified" },
        ],
      },
    });
    await expect(
      publishPreparedFix(input({ provider: fakeProvider.provider, files })),
    ).resolves.toMatchObject({ commit_sha: COMMIT });
  });

  test("accepts an existing ref and rejects a mismatched ref", async () => {
    const exists = fake({ ref: { status: "exists", sha: COMMIT } });
    await expect(publishPreparedFix(input({ provider: exists.provider }))).resolves.toMatchObject({
      ref_status: "exists",
    });
    expect(exists.calls.at(-1)).toBe("ref");

    const mismatch = fake({ ref: { sha: SHA } });
    await expect(publishPreparedFix(input({ provider: mismatch.provider }))).rejects.toThrow(/ref mismatch/);
    expect(mismatch.calls).toEqual(["prInfo", "create", "compare", "prInfo", "ref"]);
  });

  test("rejects invalid or unsupported input before mutation", async () => {
    const withoutHeadRepo = snapshot();
    Reflect.deleteProperty(withoutHeadRepo, "head_repo");
    const withoutCrossRepository = snapshot();
    Reflect.deleteProperty(withoutCrossRepository, "is_cross_repository");
    const cases: Array<[string, Partial<PreparedFixPublication>]> = [
      ["missing capability", { provider: { name: "nope" } as VcsProvider }],
      ["fork", { snapshot: snapshot({ is_cross_repository: true }) }],
      ["missing head repository", { snapshot: withoutHeadRepo }],
      ["missing cross-repository evidence", { snapshot: withoutCrossRepository }],
      ["limit", { diff_bytes: 101 }],
      ["denied path", { files: [{ path: ".github/x", text: "x", mode: "100644" }] }],
      ["mode", { files: [{ path: "src/a", text: "x", mode: "100000" }] as never }],
      ["NUL", { files: [{ path: "src/a", text: "x\0", mode: "100644" }] }],
      ["noncanonical date", { receipt_created_at: "2026-09-22T01:02:03.00Z" }],
      ["unsafe branch", { branch: "refs//bad" }],
      ["trailing slash branch", { branch: "revu/fix/" }],
      ["repeated slash branch", { branch: "revu//fix" }],
      ["dot component branch", { branch: "revu/.fix" }],
      ["lock component branch", { branch: "revu/fix.lock" }],
      ["dot suffix branch", { branch: "revu/fix." }],
      ["double dot branch", { branch: "revu/../fix" }],
    ];
    for (const [, overrides] of cases) {
      const fakeProvider = fake();
      await expect(
        publishPreparedFix(input({ provider: fakeProvider.provider, ...overrides })),
      ).rejects.toThrow();
      expect(fakeProvider.calls).toEqual([]);
    }
  });

  test("rejects protected paths case-insensitively", async () => {
    for (const path of [
      ".git",
      ".Git/config",
      ".github/workflows/ci.yml",
      ".GITHUB/workflows/ci.yml",
      "engine/config",
      "ENGINE/config",
      ".revu.yaml",
      ".REVU.YAML",
      ".coderabbit.yaml",
      ".CODERABBIT.YAML",
    ]) {
      const fakeProvider = fake();
      await expect(
        publishPreparedFix(
          input({ provider: fakeProvider.provider, files: [{ path, text: "x", mode: "100644" }] }),
        ),
      ).rejects.toThrow(/invalid prepared fix file/);
      expect(fakeProvider.calls).toEqual([]);
    }
  });

  test("stops at stale first checkpoint without creating objects", async () => {
    const fakeProvider = fake({ snapshots: [snapshot({ head_sha: COMMIT })] });
    await expect(publishPreparedFix(input({ provider: fakeProvider.provider }))).rejects.toThrow(
      /snapshot changed/,
    );
    expect(fakeProvider.calls).toEqual(["prInfo"]);
  });

  test("rejects mismatched base tree, blob count, or commit proof", async () => {
    for (const commit of [{ base_tree_sha: SHA }, { blob_count: 2 }, { commit_sha: "bad" }]) {
      const fakeProvider = fake({ commit });
      await expect(publishPreparedFix(input({ provider: fakeProvider.provider }))).rejects.toThrow(
        /commit proof/,
      );
      expect(fakeProvider.calls).toEqual(["prInfo", "create"]);
    }
  });

  test("rejects added, deleted, renamed, duplicate, extra, or missing comparison paths", async () => {
    for (const files of [
      [{ path: "src/a.ts", status: "added" }],
      [{ path: "src/a.ts", status: "deleted" }],
      [{ path: "src/a.ts", status: "renamed", previous_path: "src/b.ts" }],
      [
        { path: "src/a.ts", status: "modified" },
        { path: "src/a.ts", status: "modified" },
      ],
      [{ path: "src/b.ts", status: "modified" }],
      [],
    ]) {
      const fakeProvider = fake({ compare: { files } });
      await expect(publishPreparedFix(input({ provider: fakeProvider.provider }))).rejects.toThrow(
        /comparison/,
      );
      expect(fakeProvider.calls).toEqual(["prInfo", "create", "compare"]);
    }
  });

  test("stops at stale second checkpoint without creating a ref", async () => {
    const fakeProvider = fake({ snapshots: [snapshot(), snapshot({ head_ref: "changed" })] });
    await expect(publishPreparedFix(input({ provider: fakeProvider.provider }))).rejects.toThrow(
      /snapshot changed/,
    );
    expect(fakeProvider.calls).toEqual(["prInfo", "create", "compare", "prInfo"]);
  });
});
