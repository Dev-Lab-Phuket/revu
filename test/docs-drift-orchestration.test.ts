import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const files = ["src/cli/local.ts", "src/cli/pr.ts"];

test("local and PR prepare one chunk documentation map before routing", async () => {
  for (const file of files) {
    const source = await readFile(file, "utf8");
    expect(source).toContain("prepareChunkDocumentation({");
    expect(source).toContain("chunks: scheduledChunks");
    expect(source).toContain("base_sha: input.base_sha");
    expect(source).toContain("changes: input.prepared_changes");
    expect(source).toContain("reader: input.base_tree_reader");
    expect(source).toContain("documentationByChunk,");
    expect(source.indexOf("prepareChunkDocumentation({")).toBeLessThan(
      source.indexOf("planReviewTaskRouting({"),
    );
    expect(source.indexOf("prepareChunkDocumentation({")).toBeLessThan(source.indexOf("prepareLocalCache({"));
  }
});

test("only task-local InputPackContext retains singular documentation", async () => {
  const sources = await Promise.all([
    ...files.map((file) => readFile(file, "utf8")),
    readFile("src/cli/local-cache.ts", "utf8"),
    readFile("src/stages/review.ts", "utf8"),
    readFile("src/input/pack.ts", "utf8"),
  ]);
  expect(sources.slice(0, 4).join("\n")).not.toContain("documentationProjection");
  expect(sources.slice(0, 4).join("\n")).not.toContain("documentation?: DocumentationProjection");
  expect(sources[4]).toContain("documentation?: DocumentationProjection");
});
