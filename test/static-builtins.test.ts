import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { parseUnifiedDiff } from "../src/input/git.ts";
import { runBuiltinStaticChecks } from "../src/stages/static/builtin.ts";
import { hasFailedBuiltin, runStaticStage } from "../src/stages/static.ts";
import type { DiffHunk, ReviewInput } from "../src/types.ts";

const sha = "a".repeat(40);
const input = (cwd: string, changed_files: string[], hunks: DiffHunk[] = []): ReviewInput => ({
  repo: "owner/repo",
  cwd,
  mode: "branch",
  base_sha: sha,
  head_sha: sha,
  changed_files,
  hunks,
});

async function sandbox(): Promise<string> {
  return mkdtemp(join(tmpdir(), "revu-static-builtins-"));
}

test("config syntax supports formats, exclusions, diagnostics, and safe failures", async () => {
  const dir = await sandbox();
  try {
    await mkdir(join(dir, ".vscode"));
    await writeFile(join(dir, "ok.toml"), "name = 'ok'\n");
    await writeFile(join(dir, "bad.toml"), "name = [\n");
    await writeFile(join(dir, "multi.yaml"), "---\na: 1\n---\nb: 2\n");
    await writeFile(join(dir, "dupe.yml"), "a: 1\na: 2\n");
    await writeFile(join(dir, "bad.json"), '{\n  "x":\n');
    await writeFile(join(dir, "skip.jsonc"), "{ // comment\n}");
    await writeFile(join(dir, "tsconfig.test.json"), "{ // comment\n}");
    await writeFile(join(dir, ".vscode", "settings.json"), "{ // comment\n}");
    await writeFile(join(dir, "schema.generated.toml"), "name = [\n");
    await mkdir(join(dir, "generated"));
    await writeFile(join(dir, "generated", "schema.yml"), "a: 1\na: 2\n");
    const [configs, secrets] = await runBuiltinStaticChecks(
      input(dir, [
        "ok.toml",
        "bad.toml",
        "multi.yaml",
        "dupe.yml",
        "bad.json",
        "skip.jsonc",
        "tsconfig.test.json",
        ".vscode/settings.json",
        "schema.generated.toml",
        "generated/schema.yml",
      ]),
    );
    expect(configs?.status).toBe("ok");
    expect(configs?.detail).toBe(
      "; coverage exclusions: vscode json=1, generated=2, jsonc=1, tsconfig/jsconfig json=1",
    );
    expect(configs?.findings.map((item) => [item.file, item.rule_id])).toEqual([
      ["bad.json", "static:config-syntax:json"],
      ["bad.toml", "static:config-syntax:toml"],
      ["dupe.yml", "static:config-syntax:yaml"],
    ]);
    expect(configs?.findings.find((item) => item.file === "bad.json")?.line).toBe(2);
    expect(configs?.findings.find((item) => item.file === "dupe.yml")?.line).toBe(2);
    expect(secrets?.status).toBe("skipped");

    await writeFile(join(dir, "bad-utf8.toml"), new Uint8Array([0xff]));
    await writeFile(join(dir, "later-bad.toml"), "name = [\n");
    const invalid = await runBuiltinStaticChecks(input(dir, ["bad-utf8.toml", "later-bad.toml"]));
    expect(invalid[0]).toMatchObject({
      status: "failed",
      detail: "incomplete config coverage: invalid utf-8=1",
    });
    expect(invalid[0]?.findings.map((item) => item.file)).toEqual(["later-bad.toml"]);
    const deleted = await runBuiltinStaticChecks({
      ...input(dir, ["deleted.toml"]),
      source_snapshot: {
        version: 1,
        patch: "x",
        entries: [{ path: "deleted.toml", deleted: true }],
        digest: "x",
      },
    });
    expect(deleted[0]).toMatchObject({ status: "skipped", detail: "no supported changed files" });
    await writeFile(join(dir, "empty.json"), "");
    await writeFile(join(dir, "empty.toml"), "");
    await writeFile(join(dir, "empty.yaml"), "");
    const empty = await runBuiltinStaticChecks(
      input(
        dir,
        ["empty.json", "empty.toml", "empty.yaml"],
        [{ file: "empty.json", text: "", new_start: 1, new_lines: 0, added_lines: [] }],
      ),
    );
    expect(empty[0]).toMatchObject({ status: "ok" });
    expect(empty[0]?.findings.map((item) => item.rule_id)).toEqual(["static:config-syntax:json"]);
    await symlink("/tmp", join(dir, "escape.toml"));
    const unsafe = await runBuiltinStaticChecks(input(dir, ["escape.toml"]));
    expect(unsafe[0]).toMatchObject({ status: "failed" });
    expect((await runBuiltinStaticChecks(input(dir, ["../escape.toml"])))[0]).toMatchObject({
      status: "failed",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("oversized migration snapshots are excluded from config syntax but their added text is scanned for secrets", async () => {
  const dir = await sandbox();
  try {
    const file = "apps/backend/src/database/migrations/.snapshot-axis.json";
    const token = "ghp_" + "Abcdefghijklmnopqrstuvwxyz0123456789";
    const line = JSON.stringify({ fixture: token });
    await mkdir(join(dir, dirname(file)), { recursive: true });
    await writeFile(join(dir, file), line + " ".repeat(2 * 1024 * 1024));
    const unfiltered = input(
      dir,
      [file],
      [{ file, text: `+${line}`, new_start: 1, new_lines: 1, added_lines: [1] }],
    );
    const results = await runStaticStage([], input(dir, []), undefined, { builtinInput: unfiltered });
    expect(results.find((result) => result.tool === "config-syntax")).toMatchObject({
      status: "skipped",
      detail: "no supported changed files; coverage exclusions: generated=1",
      findings: [],
    });
    expect(hasFailedBuiltin(results)).toBe(false);
    expect(results.find((result) => result.tool === "secrets")?.findings).toMatchObject([
      { file, rule_id: "static:secrets:github" },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("oversized hand-written JSON still fails config syntax coverage", async () => {
  const dir = await sandbox();
  try {
    const file = ".snapshot-axis.json";
    await writeFile(join(dir, file), `{}${" ".repeat(2 * 1024 * 1024)}`);
    const [configs] = await runBuiltinStaticChecks(input(dir, [file]));
    expect(configs).toMatchObject({
      status: "failed",
      detail: "incomplete config coverage: read limit exceeded=1",
      findings: [],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("secrets use exact boundaries, additions, caps, redaction, and PEM context", async () => {
  const dir = await sandbox();
  const classic = "ghp_" + "Abcdefghijklmnopqrstuvwxyz0123456789";
  const pat =
    "github_pat_" +
    "abcdefghijklmnopqrstuv" +
    "_" +
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456";
  const stripe = "sk_live_" + "Abcdefghijklmnopqrstuvwxyz0123456789";
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  try {
    const hunk = (text: string, added_lines: number[], new_start = 10): DiffHunk => ({
      file: "fixture.txt",
      text,
      added_lines,
      new_start,
      new_lines: added_lines.length,
    });
    const added = [
      `+classic=${classic}`,
      `+pat=${pat}`,
      `+stripe=${stripe}`,
      `+ignored=sk_test_${"Abcdefghijklmnopqrstuvwxyz0123456789"}`,
      `+edge=x${classic}`,
    ].join("\n");
    const first = await runBuiltinStaticChecks(input(dir, [], [hunk(added, [10, 11, 12, 13, 14])]));
    expect(first[1]?.findings.map((item) => item.rule_id)).toEqual([
      "static:secrets:github",
      "static:secrets:github-pat",
      "static:secrets:stripe-secret",
    ]);
    expect(JSON.stringify(first)).not.toContain(classic);
    expect(JSON.stringify(first)).not.toContain(pat);
    expect(JSON.stringify(first)).not.toContain(stripe);

    const concentrated = `ghp_abcdefgh${"a".repeat(28)}`;
    const diversity = await runBuiltinStaticChecks(
      input(dir, [], [hunk(`+concentrated=${concentrated}`, [10])]),
    );
    expect(diversity[1]?.findings).toHaveLength(1);
    expect(diversity[1]?.findings[0]?.rule_id).toBe("static:secrets:github");

    const pemLines = pem.trimEnd().split("\n");
    const pemHunk = hunk(
      pemLines.map((line, index) => (index === 1 ? `+${line}` : ` ${line}`)).join("\n"),
      [11],
    );
    const second = await runBuiltinStaticChecks(input(dir, [], [pemHunk]));
    expect(second[1]?.findings).toHaveLength(1);
    expect(second[1]?.findings[0]).toMatchObject({ rule_id: "static:secrets:pem", line: 11 });
    expect(JSON.stringify(second)).not.toContain(pem);

    const unchangedPem = await runBuiltinStaticChecks(
      input(dir, [], [hunk([...pemLines.map((line) => ` ${line}`), "+"].join("\n"), [10 + pemLines.length])]),
    );
    expect(unchangedPem[1]?.findings).toHaveLength(0);

    const duplicate = await runBuiltinStaticChecks(
      input(dir, [], [hunk(`+x=${classic}`, [10]), hunk(`+x=${classic}`, [10])]),
    );
    expect(duplicate[1]?.findings).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("secrets mirror parseUnifiedDiff hunk-body semantics", async () => {
  const dir = await sandbox();
  const classic = "ghp_" + "Abcdefghijklmnopqrstuvwxyz0123456789";
  try {
    const replacement = parseUnifiedDiff(
      [
        "diff --git a/fixture.txt b/fixture.txt",
        "--- a/fixture.txt",
        "+++ b/fixture.txt",
        "@@ -1 +1 @@",
        "-old",
        "\\ No newline at end of file",
        `+${classic}`,
      ].join("\n"),
    );
    const replaced = await runBuiltinStaticChecks(input(dir, [], replacement));
    expect(replaced[1]?.findings.map((item) => item.rule_id)).toEqual(["static:secrets:github"]);

    const literalPlus = parseUnifiedDiff(
      [
        "diff --git a/fixture.txt b/fixture.txt",
        "--- /dev/null",
        "+++ b/fixture.txt",
        "@@ -0,0 +1 @@",
        `+++${classic}`,
      ].join("\n"),
    );
    const added = await runBuiltinStaticChecks(input(dir, [], literalPlus));
    expect(added[1]?.findings.map((item) => item.rule_id)).toEqual(["static:secrets:github"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("secrets scan unique hunks linearly, count separators, and enforce finding caps", async () => {
  const dir = await sandbox();
  const classic = "ghp_" + "Abcdefghijklmnopqrstuvwxyz0123456789";
  const stripe = "sk_live_" + "Abcdefghijklmnopqrstuvwxyz0123456789";
  const hunk = (text: string, lines: number[], new_start = 1): DiffHunk => ({
    file: "fixture.txt",
    text,
    added_lines: lines,
    new_start,
    new_lines: lines.length,
  });
  try {
    const linearLines = 20_000;
    const linear = await runBuiltinStaticChecks(
      input(
        dir,
        [],
        [
          hunk(
            Array.from({ length: linearLines }, () => "+plain").join("\n"),
            Array.from({ length: linearLines }, (_, index) => index + 1),
          ),
        ],
      ),
    );
    expect(linear[1]).toMatchObject({ status: "ok", findings: [] });

    const limit = 8 * 1024 * 1024;
    const blank = await runBuiltinStaticChecks(
      input(dir, [], [hunk(`+${" ".repeat(limit - 2)}\n+\n+\n+`, [1, 2, 3, 4])]),
    );
    expect(blank[1]).toMatchObject({ status: "failed", detail: "scan limit exceeded" });

    const deletedText = "x".repeat(limit + 1);
    const deletion = await runBuiltinStaticChecks(
      input(dir, [], [hunk(`-${deletedText}\n+${classic}`, [1])]),
    );
    expect(deletion[1]?.findings.map((item) => item.rule_id)).toEqual(["static:secrets:github"]);

    const context = "x".repeat(Math.floor(limit * 0.75));
    const overlapping = await runBuiltinStaticChecks(
      input(dir, [], [hunk(`+${classic}\n ${context}`, [1]), hunk(` ${context}\n+${stripe}`, [3], 2)]),
    );
    expect(overlapping[1]).toMatchObject({ status: "ok" });
    expect(overlapping[1]?.findings.map((item) => item.rule_id)).toEqual([
      "static:secrets:github",
      "static:secrets:stripe-secret",
    ]);

    const first499 = Array.from({ length: 499 }, () => `+${classic}`);
    const overflow = await runBuiltinStaticChecks(
      input(
        dir,
        [],
        [
          hunk(
            [...first499, `+${classic} ${stripe}`].join("\n"),
            Array.from({ length: 500 }, (_, index) => index + 1),
          ),
        ],
      ),
    );
    expect(overflow[1]).toMatchObject({ status: "failed", detail: "finding limit exceeded" });
    expect(overflow[1]?.findings).toHaveLength(500);

    const exact = await runBuiltinStaticChecks(
      input(
        dir,
        [],
        [
          hunk(
            Array.from({ length: 500 }, () => `+${classic}`).join("\n"),
            Array.from({ length: 500 }, (_, index) => index + 1),
          ),
        ],
      ),
    );
    expect(exact[1]).toMatchObject({ status: "ok" });
    expect(exact[1]?.findings).toHaveLength(500);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("disabled checks and file cap report truthful skipped or failed states", async () => {
  const dir = await sandbox();
  try {
    const disabled = await runBuiltinStaticChecks(input(dir, [], []), {
      configSyntax: false,
      secrets: false,
    });
    expect(disabled.map((item) => item.status)).toEqual(["skipped", "skipped"]);
    for (let index = 0; index < 201; index++) await writeFile(join(dir, `${index}.json`), "{}");
    const result = await runBuiltinStaticChecks(
      input(
        dir,
        Array.from({ length: 201 }, (_, index) => `${index}.json`),
      ),
    );
    expect(result[0]).toMatchObject({
      status: "failed",
      detail: "incomplete config coverage: read limit exceeded=1",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
