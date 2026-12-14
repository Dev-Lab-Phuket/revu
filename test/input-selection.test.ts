import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config.ts";
import {
  DEFAULT_REVIEW_IGNORE,
  type FileClassification,
  classifyFile,
  detectTrivialChange,
  effectiveReviewIgnore,
  selectReviewInput,
} from "../src/input/selection.ts";
import type { ReviewInput } from "../src/types.ts";

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "revu-selection-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@example.com"]);
  await git(dir, ["config", "user.name", "A"]);
  await writeFile(join(dir, "a.ts"), "one\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "init"]);
  return dir;
}

describe("input selection", () => {
  test("applies ignore defaults, explicit empty, repo extension and filters hunks immutably", async () => {
    const input = reviewInput({
      changed_files: ["src/a.ts", "dist/app.map", "vendor/generated/x.ts"],
      hunks: [hunk("src/a.ts"), hunk("dist/app.map")],
    });
    const defaults = await selectReviewInput(input);
    const none = await selectReviewInput(input, { reviewIgnore: [] });
    const repoIgnored = await selectReviewInput(input, { reviewIgnore: [], repoIgnore: ["src/**"] });

    expect(defaults.excluded.map((item) => [item.file, item.source])).toEqual([
      ["dist/app.map", "review.ignore"],
      ["vendor/generated/x.ts", "review.ignore"],
    ]);
    expect(defaults.input.changed_files).toEqual(["src/a.ts"]);
    expect(defaults.input.hunks.map((item) => item.file)).toEqual(["src/a.ts"]);
    expect(defaults.originalFileCount).toBe(3);
    expect(input.changed_files).toEqual(["src/a.ts", "dist/app.map", "vendor/generated/x.ts"]);
    const malformed = await selectReviewInput(input, { reviewIgnore: ["../unsafe"] });
    expect(malformed.diagnostics).toContain("review.ignore: ignored unsafe pattern ../unsafe");
    expect(none.excluded).toEqual([]);
    expect(repoIgnored.excluded).toEqual([{ file: "src/a.ts", source: "repo.ignore" }]);
    expect(effectiveReviewIgnore({})).toEqual(DEFAULT_REVIEW_IGNORE);
    expect(effectiveReviewIgnore({ reviewIgnore: ["a/**"], repoIgnore: ["b/**"] })).toEqual(["a/**", "b/**"]);
  });

  test("classifies and ignores MikroORM migration snapshots by default, not lookalike JSON", async () => {
    const snapshot = "apps/backend/src/database/migrations/.snapshot-axis.json";
    const rootSnapshot = "migrations/.snapshot-axis.json";
    const handWritten = [
      "apps/backend/src/database/.snapshot-axis.json",
      "apps/backend/src/database/migrations/settings.json",
      "migrations/snapshot-axis.json",
      "migrations/.snapshot-.json",
      "migrations/fixtures/.snapshot-axis.json",
    ];
    const dir = await repo();
    try {
      const input = reviewInput({
        cwd: dir,
        base_sha: await gitOut(dir, ["rev-parse", "HEAD"]),
        changed_files: [snapshot, rootSnapshot, ...handWritten],
        hunks: [snapshot, rootSnapshot, ...handWritten].map((path) => hunk(path)),
      });
      const reviewIgnore = ConfigSchema.parse({}).review.ignore;
      expect(reviewIgnore).toEqual(DEFAULT_REVIEW_IGNORE);
      const selected = await selectReviewInput(input, { reviewIgnore });
      expect(selected.excluded).toEqual([
        { file: snapshot, source: "review.ignore" },
        { file: rootSnapshot, source: "review.ignore" },
      ]);
      expect(selected.input.changed_files).toEqual(handWritten.toSorted());
      expect(selected.input.hunks.map((item) => item.file)).toEqual(handWritten);
      expect(selected.classifications[snapshot]).toBe("config");
      expect(selected.classifications[rootSnapshot]).toBe("config");
      expect(classifyFile(snapshot.replaceAll("/", "\\"))).toBe("config");
      expect(handWritten.map(classifyFile)).toEqual(handWritten.map(() => "source"));
      const included = await selectReviewInput(input, { reviewIgnore: [] });
      expect(included.excluded).toEqual([]);
      expect(included.classifications[snapshot]).toBe("config");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("uses nearest base yaml path_filters, exclude wins, malformed fails open", async () => {
    const dir = await repo();
    try {
      await mkdir(join(dir, "apps/web/src"), { recursive: true });
      await writeFile(join(dir, ".coderabbit.yaml"), "reviews:\n  path_filters: ['**/*.ts']\n");
      await writeFile(
        join(dir, "apps/web/.revu.yml"),
        "reviews:\n  path_filters: ['src/**', '!src/skip.ts']\n",
      );
      await git(dir, ["add", "."]);
      await git(dir, ["commit", "-m", "filters"]);
      const base = await gitOut(dir, ["rev-parse", "HEAD"]);
      await writeFile(join(dir, "apps/web/.revu.yml"), "reviews: [");
      const input = reviewInput({
        cwd: dir,
        base_sha: base,
        changed_files: ["apps/web/src/keep.ts", "apps/web/src/skip.ts", "apps/web/test/x.ts"],
        hunks: [],
      });
      const selected = await selectReviewInput(input, { reviewIgnore: [] });

      expect(selected.excluded).toEqual([
        { file: "apps/web/src/skip.ts", source: "apps/web/.revu.yml reviews.path_filters" },
        { file: "apps/web/test/x.ts", source: "apps/web/.revu.yml reviews.path_filters" },
      ]);
      expect(selected.input.changed_files).toEqual(["apps/web/src/keep.ts"]);
      expect(selected.diagnostics).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("malformed base path_filters fail open with diagnostic", async () => {
    const dir = await repo();
    try {
      await writeFile(join(dir, ".coderabbit.yaml"), "reviews:\n  path_filters: nope\n");
      await git(dir, ["add", ".coderabbit.yaml"]);
      await git(dir, ["commit", "-m", "bad"]);
      const selected = await selectReviewInput(
        reviewInput({
          cwd: dir,
          base_sha: await gitOut(dir, ["rev-parse", "HEAD"]),
          changed_files: ["a.ts"],
        }),
        { reviewIgnore: [] },
      );
      expect(selected.excluded).toEqual([]);
      expect(selected.diagnostics[0]).toContain("path_filters");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("classifies mockups, locks and generated artifacts without treating HTML source as docs", () => {
    expect(
      [
        "pkg/mockup.html",
        "pkg/mockups/layout.html",
        "pkg/pubspec.lock",
        "pkg/layout.generated.dart",
        "pkg/generated/layout.dart",
        "src/index.html",
        "pkg/layout_test.dart",
      ].map(classifyFile),
    ).toEqual(["docs", "docs", "config", "config", "config", "source", "test"]);
  });

  test("generated manifests take artifact precedence while ordinary manifests and locks retain classification", () => {
    const manifests = ["package.json", "Gemfile", "Cargo.toml", "go.mod", "composer.json", "pyproject.toml"];
    for (const name of manifests) {
      expect(classifyFile(name)).toBe("source");
      expect(classifyFile(`pkg/${name}`)).toBe("source");
      expect(classifyFile(`test/${name}`)).toBe("source");
      expect(classifyFile(`generated/${name}`)).toBe("config");
      expect(classifyFile(`pkg/generated/${name}`)).toBe("config");
      expect(classifyFile(`pkg\\generated\\${name}`)).toBe("config");
    }
    for (const name of [
      "package-lock.json",
      "bun.lock",
      "yarn.lock",
      "pnpm-lock.yaml",
      "Gemfile.lock",
      "go.sum",
    ]) {
      expect(classifyFile(name)).toBe("config");
      expect(classifyFile(`generated/${name}`)).toBe("config");
    }
  });

  test.each(
    [
      "bun.lock",
      "bun.lockb",
      "package-lock.json",
      "yarn.lock",
      "pnpm-lock.yaml",
      "Gemfile.lock",
      "Cargo.lock",
      "go.sum",
      "composer.lock",
      "Pipfile.lock",
      "pubspec.lock",
    ].flatMap((name) =>
      ["", "pkg/src/", "test/", "tests/", "spec/", "__tests__/", "docs/", "pkg/generated/"].map<
        [string, FileClassification]
      >((prefix) => [prefix + name, "config"]),
    ),
  )("classifies lockfile %s as %s before path heuristics", (path, expected) => {
    expect(classifyFile(path)).toBe(expected);
    expect(classifyFile(path.replaceAll("/", "\\"))).toBe(expected);
  });

  test.each(
    ["package.json", "Gemfile", "Cargo.toml", "go.mod", "composer.json", "pyproject.toml"].flatMap((name) => [
      ...["", "pkg/src/", "test/", "docs/"].map<[string, FileClassification]>((prefix) => [
        prefix + name,
        "source",
      ]),
      ...["generated/", "pkg/test/generated/", "docs/generated/"].map<[string, FileClassification]>(
        (prefix) => [prefix + name, "config"],
      ),
    ]),
  )("classifies manifest %s as %s with artifact precedence", (path, expected) => {
    expect(classifyFile(path)).toBe(expected);
  });

  test.each<[string, FileClassification]>([
    ["src/main.ts", "source"],
    ["src/index.html", "source"],
    ["test/main.ts", "test"],
    ["tests/README.md", "test"],
    ["docs/main.test.ts", "test"],
    ["docs/main.ts", "docs"],
    ["README.mdx", "docs"],
    ["themes/dark.json", "docs"],
    ["themes/runtime.ts", "source"],
    ["src/policy.json", "source"],
    ["test/mockup.html", "docs"],
    ["docs/mockup.generated.html", "config"],
    ["test/main.generated.ts", "config"],
    ["docs/generated/README.md", "config"],
    [".github/workflows/ci.yml", "config"],
    [".github/workflows/test.yml", "test"],
    ["test/.github.yml", "test"],
    ["src/generatedish/main.ts", "source"],
  ])("preserves classifier precedence for %s as %s", (path, expected) => {
    expect(classifyFile(path)).toBe(expected);
  });

  test("classifies files and preserves full_hunks override data", async () => {
    expect(
      [
        "src/a.ts",
        "src/a.test.ts",
        "spec/a.ts",
        "README.md",
        "docs/x.txt",
        ".github/workflows/ci.yml",
        "package-lock.json",
        "themes/dark.json",
        "src\\windows.test.ts",
        "unknown.file",
        "src/auth/policy.json",
        "schemas/request.json",
        "themes/runtime.ts",
      ].map(classifyFile),
    ).toEqual([
      "source",
      "test",
      "test",
      "docs",
      "docs",
      "config",
      "config",
      "docs",
      "test",
      "source",
      "source",
      "source",
      "source",
    ]);
    const selected = await selectReviewInput(reviewInput({ changed_files: ["src/a.ts"] }), {
      reviewIgnore: [],
      fullHunks: ["spec/**"],
    });
    expect(selected.full_hunks).toEqual(["spec/**"]);
    expect(selected.classifications).toEqual({ "src/a.ts": "source" });
  });
});

describe("trivial change detection", () => {
  test("leaves docs/config changes for review routing while detecting dependency-only bumps", async () => {
    expect(
      (await detectTrivialChange(reviewInput({ changed_files: ["README.md", "package-lock.json"] }))).reason,
    ).toBe(null);
    expect(
      (
        await detectTrivialChange(
          reviewInput({
            changed_files: ["package.json", "package-lock.json"],
            hunks: [hunk("package.json", '@@ -1 +1 @@\n-"foo": "1.0.0"\n+"foo": "1.0.1"')],
          }),
        )
      ).reason,
    ).toBe("dependency-version-only");
    expect(
      (
        await detectTrivialChange(
          reviewInput({ changed_files: ["package.json", "package-lock.json"], hunks: [] }),
        )
      ).reason,
    ).toBe(null);
    expect(
      (
        await detectTrivialChange(
          reviewInput({
            changed_files: ["package.json"],
            hunks: [hunk("package.json", '@@ -1 +1 @@\n-"foo": "1.0.0"\n+"foo": "1.0.1"')],
          }),
        )
      ).reason,
    ).toBe(null);
    expect(
      (
        await detectTrivialChange(
          reviewInput({
            changed_files: ["package.json", "package-lock.json"],
            hunks: [hunk("package.json", '@@ -1 +1 @@\n-"foo": "1.0.0"\n+"script": "test"')],
          }),
        )
      ).reason,
    ).toBe(null);
  });

  test("detects whitespace-only branch and staged diffs", async () => {
    const dir = await repo();
    try {
      await writeFile(join(dir, "a.ts"), "one  \n");
      await git(dir, ["commit", "-am", "space"]);
      expect(
        (
          await detectTrivialChange(
            reviewInput({ cwd: dir, base_sha: "HEAD~1", head_sha: "HEAD", changed_files: ["a.ts"] }),
          )
        ).reason,
      ).toBe("whitespace-only");
      await writeFile(join(dir, "a.ts"), "one    \n");
      await git(dir, ["add", "a.ts"]);
      expect(
        (await detectTrivialChange(reviewInput({ cwd: dir, mode: "staged", changed_files: ["a.ts"] })))
          .reason,
      ).toBe("whitespace-only");
      await writeFile(join(dir, "a.ts"), "two\n");
      await git(dir, ["commit", "-am", "content"]);
      const nonWhitespace = await detectTrivialChange(
        reviewInput({ cwd: dir, base_sha: "HEAD~1", head_sha: "HEAD", changed_files: ["a.ts"] }),
      );
      expect(nonWhitespace.reason).toBe(null);
      expect(nonWhitespace.diagnostics).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("treats git diff -w failures as nontrivial with one diagnostic", async () => {
    const dir = await repo();
    try {
      await writeFile(join(dir, "a.ts"), "two\n");
      await git(dir, ["commit", "-am", "content"]);
      const result = await detectTrivialChange(
        reviewInput({ cwd: dir, base_sha: "not-a-commit", head_sha: "HEAD", changed_files: ["a.ts"] }),
      );
      expect(result.reason).toBe(null);
      expect(result.diagnostics).toEqual(["Selection diagnostic: git diff -w failed"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function reviewInput(overrides: Partial<ReviewInput> = {}): ReviewInput {
  return {
    repo: "/repo",
    cwd: "/repo",
    mode: "branch",
    base_sha: "base",
    head_sha: "head",
    changed_files: ["a.ts"],
    hunks: [hunk("a.ts")],
    ...overrides,
  };
}
function hunk(file: string, text = "@@ -1 +1 @@\n-one\n+two") {
  return { file, text, new_start: 1, new_lines: 1, added_lines: [1] };
}
async function git(cwd: string, args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(stderr);
}
async function gitOut(cwd: string, args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(stderr);
  return stdout.trimEnd();
}
