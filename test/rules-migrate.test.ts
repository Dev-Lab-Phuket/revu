import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  __rulesMigrateTestHooks,
  applyRulesMigration,
  finalizeRulesMigration,
  inspectRulesMigrationReceipt,
  parseMigrationManifest,
  planRulesMigration,
  confirmRulesMigration as prepareRulesMigration,
  recoverRulesMigration,
} from "../src/cli/rules-migrate.ts";
import { LearningStore } from "../src/memory/learnings.ts";

const source = (path = "src/a.ts", instructions = "Keep APIs stable") =>
  `reviews:\n  path_instructions:\n    - path: ${path}\n      instructions: ${instructions}\n`;
const learning = (pattern = "src/a.ts", id = "coderabbit:src/a.ts#keep-apis-stable") =>
  `- id: L-0001\n  kind: rule\n  scope: rule\n  pattern: ${JSON.stringify(pattern)}\n  rule_id: ${id}\n  statement: Keep it\n  source: { pr: 1, thread: t, author: me }\n  hits: 0\n  last_hit: null\n  created: 2026-01-01\n`;

function barrier() {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { waiting, release };
}

async function confirmRulesMigration(
  plan: Awaited<ReturnType<typeof planRulesMigration>>,
  acceptance: { configs: readonly string[]; confirmLearning?: boolean },
) {
  const confirmation = await prepareRulesMigration(plan, { configs: acceptance.configs });
  await finalizeRulesMigration(confirmation, true);
  return confirmation;
}

async function repo(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "revu-migrate-"));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), text);
  }
  for (const args of [["init"], ["add", "."]]) {
    const child = Bun.spawn(["git", "-C", root, ...args], { stderr: "pipe" });
    if (await child.exited) throw new Error("git fixture setup failed");
  }
  return root;
}

async function sourceHash(root: string) {
  return await readFile(join(root, ".coderabbit.yaml"), "utf8");
}

async function withRepo(files: Record<string, string>, run: (root: string) => Promise<void>) {
  const root = await repo(files);
  try {
    await run(root);
    for (const [path, text] of Object.entries(files))
      if (path.endsWith(".coderabbit.yaml") || path.endsWith(".coderabbit.yml"))
        expect(await readFile(join(root, path), "utf8")).toBe(text);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("receipt inspection classifies strict receipts and apply revalidates after races", async () => {
  await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
    const store = LearningStore.forRepo("user", "test/revu", root, join(root, ".config"));
    expect((await inspectRulesMigrationReceipt(root, store)).status).toBe("absent");
    const plan = await planRulesMigration({ repo: root, learningStore: store });
    const confirmation = await confirmRulesMigration(plan, {
      configs: plan.configs.map((config) => config.destination),
    });
    const finalized = await finalizeRulesMigration(confirmation, true);
    if (finalized.status === "aborted") throw new Error("migration unexpectedly aborted");
    __rulesMigrateTestHooks.afterManifest = () => {
      throw new Error("stop after journal");
    };
    try {
      await expect(applyRulesMigration(finalized)).rejects.toThrow("stop after journal");
    } finally {
      __rulesMigrateTestHooks.afterManifest = undefined;
    }
    const pending = await inspectRulesMigrationReceipt(root, store);
    expect(pending.status).toBe("pending");
    if (pending.status === "pending")
      expect(pending.plan.learningStore.path).toBe(
        join(await realpath(dirname(store.path)), basename(store.path)),
      );
    await recoverRulesMigration(root, store);
    expect((await inspectRulesMigrationReceipt(root, store)).status).toBe("complete");

    const next = await planRulesMigration({ repo: root, learningStore: store });
    const nextConfirmation = await confirmRulesMigration(next, {
      configs: next.configs.map((config) => config.destination),
    });
    const nextFinalized = await finalizeRulesMigration(nextConfirmation, true);
    if (nextFinalized.status === "aborted") throw new Error("migration unexpectedly aborted");
    await writeFile(join(root, ".coderabbit.yaml"), source("src/a.ts", "Changed"));
    await expect(applyRulesMigration(nextFinalized)).rejects.toThrow("migration conflict: inputs changed");
    await writeFile(join(root, ".coderabbit.yaml"), source());
  });
});
test("literal proof positive preserves CodeRabbit bytes", async () => {
  await withRepo(
    {
      ".coderabbit.yaml": `# keep\n${source()}unknown: value\n`,
      "src/a.ts": "export {};\n",
      ".revu/learnings.yaml": learning(),
    },
    async (root) => {
      const before = await sourceHash(root);
      const plan = await planRulesMigration({ repo: root });
      expect(plan.configs).toHaveLength(1);
      expect(plan.learningStore.afterText).toContain("rule_id: yaml:src/a.ts#keep-apis-stable");
      expect(plan.learningStore.afterText).toContain("coderabbit:src/a.ts#keep-apis-stable");
      expect(await sourceHash(root)).toBe(before);
    },
  );
});

test("symlink scope leaf and ancestor below repository reject", async () => {
  await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
    await symlink("src", join(root, "leaf"));
    await mkdir(join(root, "parent", "real"), { recursive: true });
    await symlink("real", join(root, "parent", "link"));
    await expect(planRulesMigration({ repo: root, dir: "leaf" })).rejects.toThrow(
      "scope must not be a symlink",
    );
    await expect(planRulesMigration({ repo: root, dir: "parent/link" })).rejects.toThrow(
      "scope must not be a symlink",
    );
  });
});

test("dangling revu aliases block source migration", async () => {
  for (const alias of [".revu.yaml", ".revu.yml"]) {
    await withRepo({ ".coderabbit.yaml": source() }, async (root) => {
      await symlink("missing", join(root, alias));
      const before = await sourceHash(root);
      const plan = await planRulesMigration({ repo: root });
      expect(plan.configs).toHaveLength(0);
      expect(plan.diagnostics).toContain(`${alias}: unreadable`);
      expect(await sourceHash(root)).toBe(before);
    });
  }
});

test("nested git directory, gitfile, and symlink stop descent", async () => {
  for (const kind of ["directory", "file", "symlink"] as const) {
    await withRepo({ ".coderabbit.yaml": source() }, async (root) => {
      const nested = join(root, kind);
      await mkdir(nested, { recursive: true });
      if (kind === "directory") await mkdir(join(nested, ".git"));
      if (kind === "file") await writeFile(join(nested, ".git"), "gitdir: elsewhere\n");
      if (kind === "symlink") await symlink("../.git", join(nested, ".git"));
      await writeFile(join(nested, ".coderabbit.yaml"), source());
      const plan = await planRulesMigration({ repo: root });
      expect(plan.configs).toHaveLength(1);
    });
  }
});

test("malformed selected and shadowed CodeRabbit block learning rewrite", async () => {
  await withRepo(
    {
      ".coderabbit.yaml": source(),
      "src/a.ts": "",
      ".revu/learnings.yaml": learning(),
      "nested/.coderabbit.yaml": "reviews: [\n",
    },
    async (root) => {
      const plan = await planRulesMigration({ repo: root });
      expect(plan.learningStore.afterText).toContain("rule_id: yaml:src/a.ts#keep-apis-stable");
      expect(plan.diagnostics).toContain("nested/.coderabbit.yaml: malformed");
    },
  );
  await withRepo(
    {
      ".coderabbit.yaml": source(),
      "src/a.ts": "",
      ".revu/learnings.yaml": learning(),
      "nested/.coderabbit.yaml": source(),
    },
    async (root) => {
      const plan = await planRulesMigration({ repo: root });
      expect(plan.learningStore.afterText).toContain("rule_id: yaml:src/a.ts#keep-apis-stable");
    },
  );
});

test("literal resolver mismatch is diagnosed", async () => {
  await withRepo(
    {
      ".coderabbit.yaml": source("nested/a.ts"),
      "nested/.revu.yml": "revu: {}\n",
      "nested/a.ts": "",
      ".revu/learnings.yaml": learning("nested/a.ts", "coderabbit:nested/a.ts#keep-apis-stable"),
    },
    async (root) => {
      const plan = await planRulesMigration({ repo: root });
      expect(plan.learningStore.afterText).toBe(await readFile(join(root, ".revu/learnings.yaml"), "utf8"));
      expect(plan.diagnostics).toContain(
        "L-0001: resolver mismatch for coderabbit:nested/a.ts#keep-apis-stable",
      );
    },
  );
});

test("bounded nested pattern has a resolver-backed witness", async () => {
  await withRepo(
    {
      "nested/.coderabbit.yaml": source("a.ts"),
      "nested/a.ts": "",
      ".revu/learnings.yaml": learning("nested/**", "coderabbit:a.ts#keep-apis-stable"),
    },
    async (root) => {
      const plan = await planRulesMigration({ repo: root });
      expect(plan.learningStore.afterText).toContain("rule_id: yaml:a.ts#keep-apis-stable");
    },
  );
});

test("unsafe absolute and traversal patterns reject before ownership", async () => {
  for (const pattern of ["/src/**", "../src/**"]) {
    await withRepo(
      {
        ".coderabbit.yaml": source("src/**"),
        "src/a.ts": "",
        ".revu/learnings.yaml": learning(pattern, "coderabbit:src/**#keep-apis-stable"),
      },
      async (root) => {
        await expect(planRulesMigration({ repo: root })).rejects.toThrow("invalid pattern");
      },
    );
  }
});

test("unsafe negated or unanchored glob and no tracked witness block ownership", async () => {
  for (const pattern of ["!src/**", "**/*.ts", "src/missing/**"]) {
    await withRepo(
      {
        ".coderabbit.yaml": source("src/**"),
        "src/a.ts": "",
        ".revu/learnings.yaml": learning(pattern, "coderabbit:src/**#keep-apis-stable"),
      },
      async (root) => {
        const plan = await planRulesMigration({ repo: root });
        expect(plan.learningStore.afterText).toBe(await readFile(join(root, ".revu/learnings.yaml"), "utf8"));
        expect(
          plan.diagnostics.some(
            (value) => value.startsWith("L-0001: unsafe pattern") || value.startsWith("L-0001: no witness"),
          ),
        ).toBe(true);
      },
    );
  }
});

test("duplicate identical entry and duplicate ID in shadowed source block ownership", async () => {
  const id = "coderabbit:src/a.ts#keep-apis-stable";
  await withRepo(
    {
      ".coderabbit.yaml":
        "reviews:\n  path_instructions:\n    - path: src/a.ts\n      instructions: Keep APIs stable\n    - path: src/a.ts\n      instructions: Keep APIs stable\n",
      "src/a.ts": "",
      ".revu/learnings.yaml": learning("src/a.ts", id),
    },
    async (root) => {
      expect((await planRulesMigration({ repo: root })).diagnostics).toContain(
        `L-0001: shadowed/duplicate for ${id}`,
      );
    },
  );
  await withRepo(
    {
      ".coderabbit.yaml": source(),
      "nested/.coderabbit.yaml": source(),
      "src/a.ts": "",
      ".revu/learnings.yaml": learning("src/a.ts", id),
    },
    async (root) => {
      expect((await planRulesMigration({ repo: root })).diagnostics).toEqual([]);
    },
  );
});

test("out-of-scope competitor and declined source recompute then block ownership", async () => {
  await withRepo(
    {
      ".coderabbit.yaml": source(),
      "nested/.coderabbit.yaml": source(),
      "nested/a.ts": "",
      ".revu/learnings.yaml": learning("nested/a.ts"),
    },
    async (root) => {
      const scoped = await planRulesMigration({ repo: root, dir: "nested" });
      expect(scoped.diagnostics).toContain(
        "L-0001: resolver mismatch for coderabbit:src/a.ts#keep-apis-stable",
      );
    },
  );
  await withRepo(
    {
      ".coderabbit.yaml": source(),
      "src/a.ts": "",
      ".revu/learnings.yaml": learning(),
    },
    async (root) => {
      const plan = await planRulesMigration({ repo: root });
      const declined = await confirmRulesMigration(plan, { configs: [] });
      expect(declined.plan.learningStore.afterText).toBe(
        await readFile(join(root, ".revu/learnings.yaml"), "utf8"),
      );
      expect(declined.plan.diagnostics).toContain(
        "L-0001: declined source for coderabbit:src/a.ts#keep-apis-stable",
      );
    },
  );
});

test("declines learning mutation and hostile manifests without writing", async () => {
  await withRepo({ ".coderabbit.yaml": "reviews: {}\n" }, async (root) => {
    const plan = await planRulesMigration({ repo: root });
    const confirmed = await confirmRulesMigration(plan, { configs: [] });
    expect(confirmed.plan.configs).toHaveLength(0);
    expect(await Bun.file(join(root, ".revu.yaml")).exists()).toBe(false);
    expect(() => parseMigrationManifest(JSON.stringify({ ...plan, version: 2 }))).toThrow(
      "invalid migration manifest",
    );
    expect(() => parseMigrationManifest(JSON.stringify({ ...plan, learningStore: "/tmp/x" }))).toThrow(
      "invalid migration manifest",
    );
  });
});

test("strict manifest and confirmation snapshots reject drift without writes", async () => {
  await withRepo(
    { ".coderabbit.yaml": source(), "src/a.ts": "", ".revu/learnings.yaml": learning() },
    async (root) => {
      const plan = await planRulesMigration({ repo: root });
      const invalid = [
        { ...plan, version: 2 },
        { ...plan, status: "nope" },
        { ...plan, extra: true },
        { ...plan, readSet: [...plan.readSet, plan.readSet[0]] },
        { ...plan, configs: [{ ...plan.configs[0], source: "/tmp/.coderabbit.yaml" }] },
        { ...plan, learningStore: { ...plan.learningStore, afterText: "[]\n", afterHash: "0".repeat(64) } },
      ];
      for (const value of invalid)
        expect(() => parseMigrationManifest(JSON.stringify(value), plan.learningStore.path)).toThrow(
          "invalid migration manifest",
        );
      await writeFile(join(root, ".coderabbit.yml"), source());
      await expect(confirmRulesMigration(plan, { configs: [] })).rejects.toThrow("re-preview");
    },
  );
  await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
    const userStore = join(await realpath(root), "user", "learnings.yaml");
    const plan = await planRulesMigration({ repo: root, learningStore: userStore });
    const prepared = await confirmRulesMigration(plan, { configs: [] });
    expect(await finalizeRulesMigration(prepared, false)).toEqual({ status: "aborted" });
    expect(await Bun.file(userStore).exists()).toBe(false);
  });
});

test("executes once, journals durably, and retains a complete receipt", async () => {
  await withRepo(
    { ".coderabbit.yaml": source(), "src/a.ts": "", ".revu/learnings.yaml": learning() },
    async (root) => {
      const plan = await planRulesMigration({ repo: root });
      const confirmed = await confirmRulesMigration(plan, {
        configs: plan.configs.map((c) => c.destination),
        confirmLearning: true,
      });
      const receipt = await applyRulesMigration(confirmed.plan);
      const output = receipt.configs[0];
      const learningText = receipt.learningStore.afterText;
      if (!output || learningText === null) throw new Error("missing migration output");
      const manifest = join(root, ".revu/rules-migrate-v1.json");
      expect(receipt.status).toBe("complete");
      expect(await readFile(join(root, ".revu.yaml"), "utf8")).toBe(output.afterText);
      expect(await readFile(join(root, ".revu/learnings.yaml"), "utf8")).toBe(learningText);
      expect((await lstat(manifest)).mode & 0o777).toBe(0o600);
      await expect(recoverRulesMigration(root, join(root, ".revu/learnings.yaml"))).resolves.toMatchObject({
        status: "complete",
      });
    },
  );
});

test("recovers a post-link pending receipt without reapplying learning", async () => {
  await withRepo(
    { ".coderabbit.yaml": source(), "src/a.ts": "", ".revu/learnings.yaml": learning() },
    async (root) => {
      const plan = await planRulesMigration({ repo: root });
      const confirmed = await confirmRulesMigration(plan, {
        configs: plan.configs.map((c) => c.destination),
        confirmLearning: true,
      });
      __rulesMigrateTestHooks.afterLink = () => {
        throw new Error("crash");
      };
      await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow("crash");
      __rulesMigrateTestHooks.afterLink = undefined;
      const receipt = await recoverRulesMigration(root, join(root, ".revu/learnings.yaml"));
      const learningText = receipt.learningStore.afterText;
      if (learningText === null) throw new Error("missing learning output");
      expect(receipt.status).toBe("complete");
      expect(await readFile(join(root, ".revu/learnings.yaml"), "utf8")).toBe(learningText);
    },
  );
});

test("refuses pending receipts and hostile destination state", async () => {
  await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
    const plan = await planRulesMigration({ repo: root });
    const confirmed = await confirmRulesMigration(plan, {
      configs: plan.configs.map((c) => c.destination),
      confirmLearning: false,
    });
    __rulesMigrateTestHooks.afterManifest = () => {
      throw new Error("crash");
    };
    await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow("crash");
    __rulesMigrateTestHooks.afterManifest = undefined;
    await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow("recovery required");
    await writeFile(join(root, ".revu.yaml"), "changed\n");
    await expect(recoverRulesMigration(root, join(root, ".revu/learnings.yaml"))).rejects.toThrow("conflict");
  });
});

test("rejects inventory drift and learning-before published output", async () => {
  await withRepo(
    { ".coderabbit.yaml": source(), "src/a.ts": "", ".revu/learnings.yaml": learning() },
    async (root) => {
      const plan = await planRulesMigration({ repo: root });
      const confirmed = await confirmRulesMigration(plan, {
        configs: plan.configs.map((config) => config.destination),
        confirmLearning: true,
      });
      await writeFile(join(root, "src/a.ts"), "changed");
      await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow("inputs changed");
    },
  );
  await withRepo(
    { ".coderabbit.yaml": source(), "src/a.ts": "", ".revu/learnings.yaml": learning() },
    async (root) => {
      const plan = await planRulesMigration({ repo: root });
      const confirmed = await confirmRulesMigration(plan, {
        configs: plan.configs.map((config) => config.destination),
        confirmLearning: true,
      });
      await writeFile(join(root, ".revu.yaml"), confirmed.plan.configs[0]?.afterText ?? "");
      await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow(
        /partial publication|migration changed/,
      );
    },
  );
});

test("no-op learning neither creates nor changes its store", async () => {
  await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
    const plan = await planRulesMigration({ repo: root });
    const confirmed = await confirmRulesMigration(plan, {
      configs: plan.configs.map((config) => config.destination),
      confirmLearning: false,
    });
    await applyRulesMigration(confirmed.plan);
    expect(await Bun.file(join(root, ".revu/learnings.yaml")).exists()).toBe(false);
  });
  await withRepo(
    { ".coderabbit.yaml": source(), "src/a.ts": "", ".revu/learnings.yaml": "[]\n" },
    async (root) => {
      const before = "[]\n";
      const plan = await planRulesMigration({ repo: root });
      const confirmed = await confirmRulesMigration(plan, {
        configs: plan.configs.map((config) => config.destination),
        confirmLearning: false,
      });
      await applyRulesMigration(confirmed.plan);
      expect(await readFile(join(root, ".revu/learnings.yaml"), "utf8")).toBe(before);
    },
  );
});

test("repairs stale output progress and rejects completed output loss", async () => {
  await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
    const plan = await planRulesMigration({ repo: root });
    const confirmed = await confirmRulesMigration(plan, {
      configs: plan.configs.map((config) => config.destination),
      confirmLearning: false,
    });
    __rulesMigrateTestHooks.beforeProgressWrite = () => {
      throw new Error("progress failed");
    };
    await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow("progress failed");
    __rulesMigrateTestHooks.beforeProgressWrite = undefined;
    const receipt = await recoverRulesMigration(root, join(root, ".revu/learnings.yaml"));
    expect(receipt.status).toBe("complete");
  });
  await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
    const plan = await planRulesMigration({ repo: root });
    const confirmed = await confirmRulesMigration(plan, {
      configs: plan.configs.map((config) => config.destination),
      confirmLearning: false,
    });
    __rulesMigrateTestHooks.afterLink = () => {
      throw new Error("linked");
    };
    await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow("linked");
    __rulesMigrateTestHooks.afterLink = undefined;
    const manifest = join(root, ".revu/rules-migrate-v1.json");
    const receipt = JSON.parse(await readFile(manifest, "utf8"));
    receipt.configs[0].completed = true;
    await writeFile(manifest, `${JSON.stringify(receipt)}\n`);
    await rm(join(root, ".revu.yaml"));
    await expect(recoverRulesMigration(root, join(root, ".revu/learnings.yaml"))).rejects.toThrow(
      "completed destination",
    );
  });
});

test("a newly confirmed plan replaces a valid complete receipt", async () => {
  await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
    const initial = await planRulesMigration({ repo: root });
    const accepted = await confirmRulesMigration(initial, {
      configs: initial.configs.map((config) => config.destination),
      confirmLearning: false,
    });
    await applyRulesMigration(accepted.plan);
    const next = await planRulesMigration({ repo: root });
    const confirmed = await confirmRulesMigration(next, { configs: [] });
    await expect(applyRulesMigration(confirmed.plan)).resolves.toMatchObject({ status: "complete" });
  });
});

test("recovers every persisted interruption boundary to the exact complete receipt", async () => {
  for (const hook of [
    "afterManifest",
    "afterLearningWrite",
    "afterLink",
    "afterConfigs",
    "beforeComplete",
  ] as const) {
    await withRepo(
      { ".coderabbit.yaml": source(), "src/a.ts": "", ".revu/learnings.yaml": learning() },
      async (root) => {
        const planned = await planRulesMigration({ repo: root });
        const confirmed = await confirmRulesMigration(planned, {
          configs: planned.configs.map((config) => config.destination),
          confirmLearning: true,
        });
        __rulesMigrateTestHooks[hook] = () => {
          throw new Error(hook);
        };
        try {
          await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow(hook);
        } finally {
          __rulesMigrateTestHooks[hook] = undefined;
        }
        const receipt = await recoverRulesMigration(root, join(root, ".revu/learnings.yaml"));
        expect(receipt).toEqual({ ...confirmed.plan, status: "complete", configs: receipt.configs });
        const output = receipt.configs[0];
        const learningText = receipt.learningStore.afterText;
        if (!output || learningText === null) throw new Error("missing receipt output");
        expect(await readFile(join(root, ".revu.yaml"), "utf8")).toBe(output.afterText);
        expect(await readFile(join(root, ".revu/learnings.yaml"), "utf8")).toBe(learningText);
        expect(await recoverRulesMigration(root, join(root, ".revu/learnings.yaml"))).toEqual(receipt);
      },
    );
  }
});

test("rejects manifest symlinks and preserves private migration publication modes", async () => {
  await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
    const manifest = join(root, ".revu/rules-migrate-v1.json");
    await mkdir(join(root, ".revu"));
    await symlink("../elsewhere", manifest);
    const plan = await planRulesMigration({ repo: root });
    const confirmed = await confirmRulesMigration(plan, {
      configs: plan.configs.map((config) => config.destination),
      confirmLearning: false,
    });
    await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow("symlink");
    await rm(join(root, ".revu"), { recursive: true });
    await symlink(".", join(root, ".revu"));
    await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow(/symlink|invalid migration manifest/);
  });
  await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
    const plan = await planRulesMigration({ repo: root });
    const confirmed = await confirmRulesMigration(plan, {
      configs: plan.configs.map((config) => config.destination),
      confirmLearning: false,
    });
    await applyRulesMigration(confirmed.plan);
    expect((await lstat(join(root, ".revu"))).mode & 0o777).toBe(0o700);
    expect((await lstat(join(root, ".revu/rules-migrate-v1.json"))).mode & 0o777).toBe(0o600);
    expect((await lstat(join(root, ".revu.yaml"))).mode & 0o777).toBe(0o600);
  });
});

test("destination races classify exact output and refuse every other replacement", async () => {
  for (const [name, create, succeeds] of [
    ["identical", async (root: string, text: string) => writeFile(join(root, ".revu.yaml"), text), true],
    ["conflict", async (root: string) => writeFile(join(root, ".revu.yaml"), "user\n"), false],
    ["symlink", async (root: string) => symlink(".coderabbit.yaml", join(root, ".revu.yaml")), false],
    ["directory", async (root: string) => mkdir(join(root, ".revu.yaml")), false],
  ] as const) {
    await withRepo(
      { ".coderabbit.yaml": source(), "src/a.ts": "", ".revu/learnings.yaml": learning() },
      async (root) => {
        const plan = await planRulesMigration({ repo: root });
        const confirmed = await confirmRulesMigration(plan, {
          configs: plan.configs.map((config) => config.destination),
          confirmLearning: true,
        });
        __rulesMigrateTestHooks.beforeLink = async () =>
          create(root, confirmed.plan.configs[0]?.afterText ?? "");
        try {
          if (succeeds)
            await expect(applyRulesMigration(confirmed.plan)).resolves.toMatchObject({ status: "complete" });
          else
            await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow(
              /destination|symlink|inputs changed/,
            );
        } finally {
          __rulesMigrateTestHooks.beforeLink = undefined;
        }
        expect((await readdir(root)).filter((item) => item.includes(".revu-migrate-")).length).toBe(0);
        if (!succeeds)
          expect(await readFile(join(root, ".revu.yaml"), "utf8").catch(() => name)).not.toBe(
            confirmed.plan.configs[0]?.afterText,
          );
      },
    );
  }
});

test("all execution read-set mutations conflict before any business write", async () => {
  const mutations: Array<[string, (root: string) => Promise<void>]> = [
    ["source deletion", (root) => rm(join(root, ".coderabbit.yaml"))],
    [
      "source replacement",
      (root) => writeFile(join(root, ".coderabbit.yaml"), source("src/a.ts", "changed")),
    ],
    [
      "source symlink",
      async (root) => {
        await rm(join(root, ".coderabbit.yaml"));
        await symlink("src/a.ts", join(root, ".coderabbit.yaml"));
      },
    ],
    ["new revu alias", (root) => writeFile(join(root, ".revu.yml"), "revu: {}\n")],
    ["competing config", (root) => writeFile(join(root, ".coderabbit.yml"), source())],
    ["tracked witness", (root) => writeFile(join(root, "src/a.ts"), "changed\n")],
    [
      "nested boundary",
      async (root) => {
        await mkdir(join(root, "nested", ".git"), { recursive: true });
      },
    ],
  ];
  for (const [name, mutate] of mutations) {
    await withRepo(
      { ".coderabbit.yaml": source(), "src/a.ts": "", ".revu/learnings.yaml": learning() },
      async (root) => {
        const plan = await planRulesMigration({ repo: root });
        const confirmed = await confirmRulesMigration(plan, {
          configs: plan.configs.map((config) => config.destination),
          confirmLearning: true,
        });
        await mutate(root);
        await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow(
          /inputs changed|invalid migration manifest/,
        );
        expect(await Bun.file(join(root, ".revu.yaml")).exists()).toBe(false);
        expect(await readFile(join(root, ".revu/learnings.yaml"), "utf8")).toBe(learning());
        if (name.startsWith("source")) {
          await rm(join(root, ".coderabbit.yaml"), { force: true });
          await writeFile(join(root, ".coderabbit.yaml"), source());
        }
      },
    );
  }
});

test("multi-config conflict retains first exact output, journals it, and resumes without deleting user state", async () => {
  await withRepo(
    {
      ".coderabbit.yaml": source(),
      "src/a.ts": "",
      "nested/.coderabbit.yaml": source("b.ts"),
      "nested/b.ts": "",
    },
    async (root) => {
      const plan = await planRulesMigration({ repo: root });
      const confirmed = await confirmRulesMigration(plan, {
        configs: plan.configs.map((config) => config.destination),
        confirmLearning: false,
      });
      const second = confirmed.plan.configs[1];
      if (!second) throw new Error("missing second config");
      __rulesMigrateTestHooks.afterConfigs = async () => writeFile(second.destination, "user conflict\n");
      try {
        await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow("destination");
      } finally {
        __rulesMigrateTestHooks.afterConfigs = undefined;
      }
      expect(await readFile(join(root, ".revu.yaml"), "utf8")).toBe(
        confirmed.plan.configs[0]?.afterText ?? "",
      );
      expect(await readFile(second.destination, "utf8")).toBe("user conflict\n");
      await expect(recoverRulesMigration(root, join(root, ".revu/learnings.yaml"))).rejects.toThrow(
        "destination",
      );
      await rm(second.destination);
      await expect(recoverRulesMigration(root, join(root, ".revu/learnings.yaml"))).resolves.toMatchObject({
        status: "complete",
      });
    },
  );
});

test("final authorization binds exact plans and resolver chooses one alias", async () => {
  await withRepo(
    {
      ".coderabbit.yaml": source(),
      ".coderabbit.yml": source(),
      "src/a.ts": "",
      ".revu/learnings.yaml": learning(),
    },
    async (root) => {
      const plan = await planRulesMigration({ repo: root });
      expect(plan.configs).toHaveLength(1);
      expect(plan.configs[0]?.source).toEndWith("/.coderabbit.yaml");
      const prepared = await prepareRulesMigration(plan, {
        configs: plan.configs.map((config) => config.destination),
      });
      expect(prepared.preview.learning?.diff).toContain(" rule_id: coderabbit:src/a.ts#keep-apis-stable");
      await expect(applyRulesMigration(prepared.plan)).rejects.toThrow("unconfirmed");
      await finalizeRulesMigration(prepared, false);
      await expect(applyRulesMigration(prepared.plan)).rejects.toThrow("unconfirmed");

      const mutable = await prepareRulesMigration(await planRulesMigration({ repo: root }), {
        configs: plan.configs.map((config) => config.destination),
      });
      const config = mutable.plan.configs[0];
      if (!config) throw new Error("missing config");
      config.afterText = "changed\n";
      await expect(finalizeRulesMigration(mutable, true)).rejects.toThrow("unconfirmed");

      const accepted = await prepareRulesMigration(await planRulesMigration({ repo: root }), {
        configs: plan.configs.map((config) => config.destination),
      });
      await finalizeRulesMigration(accepted, true);
      accepted.plan.diagnostics.push("mutated");
      await expect(applyRulesMigration(accepted.plan)).rejects.toThrow("unconfirmed");
    },
  );
  await withRepo(
    { ".coderabbit.yaml": "reviews: [\n", ".coderabbit.yml": source(), "src/a.ts": "" },
    async (root) => expect((await planRulesMigration({ repo: root })).configs).toHaveLength(0),
  );
  await withRepo({ ".coderabbit.yml": source(), "src/a.ts": "" }, async (root) =>
    expect((await planRulesMigration({ repo: root })).configs).toHaveLength(1),
  );
});

const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

type RecoveryReceipt = {
  learningStore: { afterText: string; afterHash: string };
  configs: Array<{ afterText: string; afterHash: string; sourceHash: string }>;
};

test("recovery rejects hostile semantic manifests before business writes", async () => {
  const mutations: Array<(receipt: RecoveryReceipt) => void> = [
    (receipt) => {
      receipt.learningStore.afterText = "[]\n";
      receipt.learningStore.afterHash = digest(receipt.learningStore.afterText);
    },
    (receipt) => {
      receipt.learningStore.afterText = receipt.learningStore.afterText.replace(
        "statement: Keep it",
        "statement: Changed",
      );
      receipt.learningStore.afterHash = digest(receipt.learningStore.afterText);
    },
    (receipt) => {
      receipt.learningStore.afterText = receipt.learningStore.afterText.replace(
        "author: me",
        "author: attacker",
      );
      receipt.learningStore.afterHash = digest(receipt.learningStore.afterText);
    },
    (receipt) => {
      receipt.learningStore.afterText += "history: altered\n";
      receipt.learningStore.afterHash = digest(receipt.learningStore.afterText);
    },
    (receipt) => {
      receipt.learningStore.afterText += learning("src/a.ts", "yaml:src/a.ts#keep-apis-stable");
      receipt.learningStore.afterHash = digest(receipt.learningStore.afterText);
    },
    (receipt) => {
      const config = receipt.configs[0];
      if (!config) throw new Error("missing config");
      config.afterText = "unrelated: yaml\n";
      config.afterHash = digest(config.afterText);
    },
    (receipt) => {
      const config = receipt.configs[0];
      if (!config) throw new Error("missing config");
      config.sourceHash = digest("mismatched\n");
    },
  ];
  for (const mutate of mutations) {
    await withRepo(
      { ".coderabbit.yaml": source(), "src/a.ts": "", ".revu/learnings.yaml": learning() },
      async (root) => {
        const plan = await planRulesMigration({ repo: root });
        const confirmed = await confirmRulesMigration(plan, {
          configs: plan.configs.map((config) => config.destination),
          confirmLearning: true,
        });
        __rulesMigrateTestHooks.afterManifest = () => {
          throw new Error("after manifest");
        };
        try {
          await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow("after manifest");
        } finally {
          __rulesMigrateTestHooks.afterManifest = undefined;
        }
        const manifest = join(root, ".revu/rules-migrate-v1.json");
        const receipt = JSON.parse(await readFile(manifest, "utf8")) as RecoveryReceipt;
        mutate(receipt);
        await writeFile(manifest, `${JSON.stringify(receipt)}\n`);
        await expect(recoverRulesMigration(root, join(root, ".revu/learnings.yaml"))).rejects.toThrow();
        expect(await Bun.file(join(root, ".revu.yaml")).exists()).toBe(false);
        expect(await readFile(join(root, ".revu/learnings.yaml"), "utf8")).toBe(learning());
      },
    );
  }
});

test("external stores survive journal creation and repo config conflicts", async () => {
  const external = await mkdtemp(join(tmpdir(), "revu-external-learning-"));
  try {
    const store = join(external, "learnings.yaml");
    await writeFile(store, learning());
    await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
      const plan = await planRulesMigration({ repo: root, learningStore: store });
      expect(await Bun.file(join(root, ".revu")).exists()).toBe(false);
      const confirmed = await confirmRulesMigration(plan, {
        configs: plan.configs.map((config) => config.destination),
      });
      await expect(applyRulesMigration(confirmed.plan)).resolves.toMatchObject({ status: "complete" });
      if (confirmed.plan.learningStore.afterText === null) throw new Error("missing learning output");
      expect(await readFile(store, "utf8")).toBe(confirmed.plan.learningStore.afterText);
    });
    await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
      const plan = await planRulesMigration({ repo: root, learningStore: store });
      const confirmed = await confirmRulesMigration(plan, {
        configs: plan.configs.map((config) => config.destination),
      });
      __rulesMigrateTestHooks.afterManifest = () => {
        throw new Error("after manifest");
      };
      try {
        await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow("after manifest");
      } finally {
        __rulesMigrateTestHooks.afterManifest = undefined;
      }
      await expect(recoverRulesMigration(root, store)).resolves.toMatchObject({ status: "complete" });
    });
    await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
      const plan = await planRulesMigration({ repo: root, learningStore: store });
      const confirmed = await confirmRulesMigration(plan, {
        configs: plan.configs.map((config) => config.destination),
      });
      await writeFile(join(root, ".revu.yaml"), "revu: {}\n");
      await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow(
        /destination|inputs changed|migration changed/,
      );
    });
  } finally {
    await rm(external, { recursive: true, force: true });
  }
});
test("destination-lock revalidation rejects changed source and aliases", async () => {
  for (const [mutate, reset] of [
    [
      (root: string) => writeFile(join(root, ".coderabbit.yaml"), source("src/a.ts", "changed")),
      (root: string) => writeFile(join(root, ".coderabbit.yaml"), source()),
    ],
    [
      (root: string) => writeFile(join(root, ".revu.yml"), "revu: {}\n"),
      (root: string) => rm(join(root, ".revu.yml")),
    ],
  ] as const) {
    await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
      const plan = await planRulesMigration({ repo: root });
      const confirmed = await confirmRulesMigration(plan, {
        configs: plan.configs.map((item) => item.destination),
      });
      const publication = barrier();
      const destination = barrier();
      __rulesMigrateTestHooks.beforePublish = async () => {
        destination.release();
        await publication.waiting;
      };
      try {
        const applying = applyRulesMigration(confirmed.plan);
        await destination.waiting;
        await mutate(root);
        publication.release();
        await expect(applying).rejects.toThrow("inputs changed");
      } finally {
        __rulesMigrateTestHooks.beforePublish = undefined;
      }
      expect(await Bun.file(join(root, ".revu/rules-migrate-v1.json")).exists()).toBe(true);
      expect(await Bun.file(join(root, ".revu.yaml")).exists()).toBe(false);
      await reset(root);
    });
  }
});

test("stale confirmed migration preserves a completed receipt byte-for-byte", async () => {
  await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
    const firstPlan = await planRulesMigration({ repo: root });
    const secondPlan = await planRulesMigration({ repo: root });
    const first = await confirmRulesMigration(firstPlan, {
      configs: firstPlan.configs.map((item) => item.destination),
    });
    const second = await confirmRulesMigration(secondPlan, {
      configs: secondPlan.configs.map((item) => item.destination),
    });
    await applyRulesMigration(first.plan);
    const manifest = join(root, ".revu/rules-migrate-v1.json");
    const complete = await readFile(manifest, "utf8");
    await expect(applyRulesMigration(second.plan)).rejects.toThrow("migration");
    expect(await readFile(manifest, "utf8")).toBe(complete);
  });
});

test("directory fsync failure leaves linked output pending and recoverable", async () => {
  await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
    const plan = await planRulesMigration({ repo: root });
    const confirmed = await confirmRulesMigration(plan, {
      configs: plan.configs.map((item) => item.destination),
    });
    __rulesMigrateTestHooks.beforeDirectorySync = () => {
      throw new Error("directory fsync failed");
    };
    try {
      await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow("directory fsync failed");
    } finally {
      __rulesMigrateTestHooks.beforeDirectorySync = undefined;
    }
    const output = confirmed.plan.configs[0];
    if (!output) throw new Error("missing output");
    expect(await readFile(join(root, ".revu.yaml"), "utf8")).toBe(output.afterText);
    expect(JSON.parse(await readFile(join(root, ".revu/rules-migrate-v1.json"), "utf8")).status).toBe(
      "pending",
    );
    expect((await readdir(root)).filter((item) => item.includes(".revu-migrate-"))).toEqual([]);
    const events: string[] = [];
    __rulesMigrateTestHooks.afterOutputFileSync = () => {
      events.push("file");
    };
    __rulesMigrateTestHooks.afterOutputDurability = () => {
      events.push("directory");
    };
    __rulesMigrateTestHooks.beforeComplete = () => {
      events.push("complete");
    };
    try {
      await expect(recoverRulesMigration(root, join(root, ".revu/learnings.yaml"))).resolves.toMatchObject({
        status: "complete",
      });
      expect(events).toEqual(["file", "directory", "complete"]);
    } finally {
      __rulesMigrateTestHooks.afterOutputFileSync = undefined;
      __rulesMigrateTestHooks.afterOutputDurability = undefined;
      __rulesMigrateTestHooks.beforeComplete = undefined;
    }
  });
});

test("learning mutation waits for migration publication lock", async () => {
  await withRepo(
    { ".coderabbit.yaml": source(), "src/a.ts": "", ".revu/learnings.yaml": learning() },
    async (root) => {
      const plan = await planRulesMigration({ repo: root });
      const confirmed = await confirmRulesMigration(plan, {
        configs: plan.configs.map((item) => item.destination),
      });
      const publication = barrier();
      const destination = barrier();
      __rulesMigrateTestHooks.beforePublish = async () => {
        destination.release();
        await publication.waiting;
      };
      try {
        const applying = applyRulesMigration(confirmed.plan);
        await destination.waiting;
        const before = await readFile(join(root, ".revu/learnings.yaml"), "utf8");
        let settled = false;
        const mutation = new LearningStore(join(root, ".revu/learnings.yaml"))
          .remove("L-0001")
          .finally(() => {
            settled = true;
          });
        await Promise.resolve();
        expect(settled).toBe(false);
        expect(await readFile(join(root, ".revu/learnings.yaml"), "utf8")).toBe(before);
        publication.release();
        await applying;
        await mutation;
      } finally {
        __rulesMigrateTestHooks.beforePublish = undefined;
      }
      expect(await new LearningStore(join(root, ".revu/learnings.yaml")).list()).toEqual([]);
    },
  );
});

test("resolver rejects a self-consistent shadowed alias receipt", async () => {
  await withRepo(
    { ".coderabbit.yaml": source(), ".coderabbit.yml": source(), "src/a.ts": "" },
    async (root) => {
      const plan = await planRulesMigration({ repo: root });
      const confirmed = await confirmRulesMigration(plan, {
        configs: plan.configs.map((item) => item.destination),
      });
      __rulesMigrateTestHooks.afterManifest = () => {
        throw new Error("stop");
      };
      try {
        await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow("stop");
      } finally {
        __rulesMigrateTestHooks.afterManifest = undefined;
      }
      const manifest = join(root, ".revu/rules-migrate-v1.json");
      const receipt = JSON.parse(await readFile(manifest, "utf8"));
      receipt.configs[0].source = join(root, ".coderabbit.yml");
      receipt.configs[0].sourceHash = digest(await readFile(join(root, ".coderabbit.yml"), "utf8"));
      await writeFile(manifest, `${JSON.stringify(receipt)}\n`);
      await expect(recoverRulesMigration(root, join(root, ".revu/learnings.yaml"))).rejects.toThrow(
        /invalid migration manifest|config authority/,
      );
      expect(await Bun.file(join(root, ".revu.yaml")).exists()).toBe(false);
    },
  );
});

test("fresh preflight writes no receipt and concurrent migrators serialize", async () => {
  await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
    const stale = await planRulesMigration({ repo: root });
    const staleConfirmed = await confirmRulesMigration(stale, {
      configs: stale.configs.map((item) => item.destination),
    });
    await writeFile(join(root, ".coderabbit.yaml"), source("src/a.ts", "changed"));
    await expect(applyRulesMigration(staleConfirmed.plan)).rejects.toThrow(
      /inputs changed|migration changed/,
    );
    expect(await Bun.file(join(root, ".revu/rules-migrate-v1.json")).exists()).toBe(false);
    await writeFile(join(root, ".coderabbit.yaml"), source());
    const firstPlan = await planRulesMigration({ repo: root });
    const secondPlan = await planRulesMigration({ repo: root });
    const first = await confirmRulesMigration(firstPlan, {
      configs: firstPlan.configs.map((item) => item.destination),
    });
    const second = await confirmRulesMigration(secondPlan, {
      configs: secondPlan.configs.map((item) => item.destination),
    });
    const hold = barrier();
    const entered = barrier();
    __rulesMigrateTestHooks.afterManifest = async () => {
      entered.release();
      await hold.waiting;
    };
    try {
      const applying = applyRulesMigration(first.plan);
      await entered.waiting;
      let secondDone = false;
      const competing = applyRulesMigration(second.plan).finally(() => {
        secondDone = true;
      });
      await Promise.resolve();
      expect(secondDone).toBe(false);
      hold.release();
      await applying;
      await expect(competing).rejects.toThrow("migration");
    } finally {
      __rulesMigrateTestHooks.afterManifest = undefined;
    }
  });
});
test("bounds near-limit learning preview diffs", async () => {
  const records = Array.from({ length: 2_000 }, (_, index) => {
    const id = `L-${String(index + 1).padStart(4, "0")}`;
    return learning()
      .replace("L-0001", id)
      .replace("thread: t", `thread: t${index}`)
      .replace("statement: Keep it", `statement: ${"x".repeat(220)}`);
  }).join("");
  await withRepo(
    { ".coderabbit.yaml": source(), "src/a.ts": "", ".revu/learnings.yaml": records },
    async (root) => {
      const storePath = join(root, ".revu/learnings.yaml");
      const before = await readFile(storePath, "utf8");
      const plan = await planRulesMigration({ repo: root });
      const preview = (
        await prepareRulesMigration(plan, {
          configs: plan.configs.map((config) => config.destination),
        })
      ).preview;
      const diff = preview.learning?.diff ?? "";
      expect(diff).toContain("-  rule_id: coderabbit:src/a.ts#keep-apis-stable");
      expect(diff).toContain("+  rule_id: yaml:src/a.ts#keep-apis-stable");
      expect(diff).toContain("+  aliases:");
      expect(
        diff
          .split("\n")
          .filter((line) => line.includes("statement:"))
          .every((line) => /^[+-]/.test(line)),
      ).toBe(true);
      expect(await readFile(storePath, "utf8")).toBe(before);
    },
  );
}, 15_000);

test("rejects alias-expanded learning output over the byte limit before mutation", async () => {
  const records = Array.from({ length: 2_000 }, (_, index) => {
    const id = `L-${String(index + 1).padStart(4, "0")}`;
    return learning()
      .replace("L-0001", id)
      .replace("thread: t", `thread: t${index}`)
      .replace("statement: Keep it", `statement: ${"x".repeat(270)}`);
  }).join("");
  const before = records;
  await withRepo(
    { ".coderabbit.yaml": source(), "src/a.ts": "", ".revu/learnings.yaml": before },
    async (root) => {
      const storePath = join(root, ".revu/learnings.yaml");
      await expect(planRulesMigration({ repo: root })).rejects.toThrow("invalid migration manifest");
      expect(await readFile(storePath, "utf8")).toBe(before);
      expect(
        await lstat(join(root, ".revu", "rules-migrate-v1.json")).catch(() => undefined),
      ).toBeUndefined();
      expect(await lstat(join(root, ".revu.yaml")).catch(() => undefined)).toBeUndefined();
    },
  );
});

test("accepted migration subset publishes only accepted candidate", async () => {
  await withRepo(
    {
      ".coderabbit.yaml": source(),
      "src/a.ts": "",
      "nested/.coderabbit.yaml": source("b.ts"),
      "nested/b.ts": "",
    },
    async (root) => {
      const plan = await planRulesMigration({ repo: root });
      const accepted = plan.configs[0];
      if (!accepted) throw new Error("missing accepted config");
      const confirmed = await confirmRulesMigration(plan, { configs: [accepted.destination] });
      await expect(applyRulesMigration(confirmed.plan)).resolves.toMatchObject({ status: "complete" });
      expect(await Bun.file(accepted.destination).exists()).toBe(true);
      expect(await Bun.file(join(root, "nested/.revu.yaml")).exists()).toBe(false);
    },
  );
});

test("output durability precedes progress for fresh and EEXIST publication", async () => {
  for (const existing of [false, true]) {
    await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
      const plan = await planRulesMigration({ repo: root });
      const confirmed = await confirmRulesMigration(plan, {
        configs: plan.configs.map((item) => item.destination),
      });
      const events: string[] = [];
      __rulesMigrateTestHooks.afterOutputFileSync = () => {
        events.push("file");
      };
      __rulesMigrateTestHooks.afterOutputDurability = () => {
        events.push("directory");
      };
      __rulesMigrateTestHooks.beforeProgressWrite = () => {
        expect(events).toEqual(["file", "directory"]);
      };
      if (existing)
        __rulesMigrateTestHooks.beforeLink = () =>
          writeFile(join(root, ".revu.yaml"), confirmed.plan.configs[0]?.afterText ?? "");
      try {
        await applyRulesMigration(confirmed.plan);
      } finally {
        __rulesMigrateTestHooks.afterOutputFileSync = undefined;
        __rulesMigrateTestHooks.afterOutputDurability = undefined;
        __rulesMigrateTestHooks.beforeProgressWrite = undefined;
        __rulesMigrateTestHooks.beforeLink = undefined;
      }
    });
  }
});

test("accepted subset recovery and decline-all apply only selected business data", async () => {
  const nestedLearning = learning("nested/b.ts", "coderabbit:b.ts#keep-apis-stable")
    .replace("L-0001", "L-0002")
    .replace("thread: t", "thread: nested");
  await withRepo(
    {
      ".coderabbit.yaml": source(),
      "src/a.ts": "",
      "nested/.coderabbit.yaml": source("b.ts"),
      "nested/b.ts": "",
      ".revu/learnings.yaml": `${learning()}${nestedLearning}`,
    },
    async (root) => {
      const plan = await planRulesMigration({ repo: root });
      const rootConfig = plan.configs[0];
      if (!rootConfig) throw new Error("missing accepted config");
      const confirmed = await confirmRulesMigration(plan, { configs: [rootConfig.destination] });
      __rulesMigrateTestHooks.afterConfigs = () => {
        throw new Error("interrupt");
      };
      try {
        await expect(applyRulesMigration(confirmed.plan)).rejects.toThrow("interrupt");
      } finally {
        __rulesMigrateTestHooks.afterConfigs = undefined;
      }
      await expect(recoverRulesMigration(root, join(root, ".revu/learnings.yaml"))).resolves.toMatchObject({
        status: "complete",
      });
      expect(await Bun.file(join(root, ".revu.yaml")).exists()).toBe(true);
      expect(await Bun.file(join(root, "nested/.revu.yaml")).exists()).toBe(false);
      const updated = await readFile(join(root, ".revu/learnings.yaml"), "utf8");
      expect(updated).toContain("rule_id: yaml:src/a.ts#keep-apis-stable");
      expect(updated).toContain("rule_id: coderabbit:b.ts#keep-apis-stable");
    },
  );
  await withRepo({ ".coderabbit.yaml": source(), "src/a.ts": "" }, async (root) => {
    const plan = await planRulesMigration({ repo: root });
    const confirmed = await confirmRulesMigration(plan, { configs: [] });
    await expect(applyRulesMigration(confirmed.plan)).resolves.toMatchObject({ status: "complete" });
    expect(await Bun.file(join(root, ".revu.yaml")).exists()).toBe(false);
  });
});
