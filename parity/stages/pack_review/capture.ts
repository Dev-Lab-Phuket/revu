export async function capture({ load }: { load: (path: string) => Promise<any> }) {
  const [pack, review, chunker] = await Promise.all([
    load("input/pack.ts"), load("stages/review.ts"), load("input/chunk.ts"),
  ]);
  const paths = ["src/example.ts", "test/example.test.ts"];
  const hunks = paths.map((file, index) => ({
    file, old_start: 1, old_lines: 1, new_start: 1, new_lines: 1,
    text: `@@ -1 +1 @@\n-old${index}\n+new${index}`, added_lines: [1], removed_lines: [1],
  }));
  const input = { mode: "branch", repo: "fixture/revu", cwd: "/fixture/revu", base_sha: "a".repeat(40),
    head_sha: "b".repeat(40), changed_files: paths, hunks };
  const rules = new Map([[paths[0], [{ rule_id: "fixture:bounds", path: "src/**", instructions: "Check the boundary.", source: "/fixture/revu/.revu.yaml", docs: [] }]]]);
  const authorInstructions = "Check the comparison carefully.";
  const prepared = pack.prepareInputPack(input, rules);
  const baseline = prepared.render();
  const stable = pack.prepareInputPack(input, rules, { toolHints: "Read-only fixture tools." });
  const volatile = { authorInstructions, recall: { status: "partial", hits: [], notes: ["unavailable provider"] } };
  const chunks = chunker.chunkReviewInput(input, rules, { maxFiles: 1, maxDiffLines: 100 });
  const classifications = { [paths[0]]: "source", [paths[1]]: "test" };
  const malformed = { reviewer: "correctness", classifications, full_hunks: ["["] };
  const absent = { reviewer: "correctness", classifications: {} };
  const profile = { name: "standard", samples: { correctness: 2, guidelines: 1, security: 1 }, chunk_max_files: 1, chunk_max_lines: 100, max_tool_reads: 40, max_parallel: 1 };
  const reviewers = [
    { source: "correctness", model: "fixture/reviewer", required: true, variant: "medium" },
    { source: "guidelines", model: "fixture/guidelines", variant: "low" },
  ];
  const routing = review.planReviewTaskRouting({ chunks, reviewers, rules, profile, reviewTests: "skip", correctnessTestsModel: "fixture/light" });
  const calls: any[] = [];
  const runner = {
    async run(options: any) {
      const role = /## Role instructions: (\w+)/.exec(options.prompt)?.[1];
      calls.push({ agent: options.agent, role, model: options.model, variant: options.variant });
      const usage = { input: 3, output: 2, cache_read: 0, cache_write: 0, reasoning: 0, turns: 1 };
      return { text: "```json\n[]\n```", tokens_est: 5, steps: 1, usage, usageComplete: true, cost_reported: 0.125, endpoint: "fixture-endpoint", provider: "fixture-provider", billing: "api" };
    },
  };
  const result = await review.runConfiguredReviews(input, rules, runner, reviewers, {}, { profile, exactChunks: chunks, routingPlan: routing, maxParallel: 1, runId: "fixture-run" });
  const wide = { ...input, hunks: [{ ...hunks[0], text: "界".repeat(70_000) }, hunks[1]] };
  const before = pack.wholeComparisonPack(wide);
  return {
    input, rules: [...rules], baseline: { prefix: prepared.prefix, text: baseline, cache: pack.inputPackCacheParts(input, rules) },
    stable: { prefix: stable.prefix, text: stable.render(), cache: pack.inputPackCacheParts(input, rules, { toolHints: "Read-only fixture tools." }) },
    volatile: { text: prepared.render(volatile), cache: pack.inputPackCacheParts(input, rules, volatile) },
    missingClassifications: prepared.render(absent), malformedFullHunks: prepared.render(malformed),
    chunks: chunks.map((chunk: any) => ({ chunk, text: prepared.render({ chunk, reviewer: "correctness", classifications }) })),
    whole: { text: before.text, files: before.files, omitted_files: before.omitted_files, truncated: before.truncated },
    routing: routing.tasks.map((task: any) => ({ id: task.task_id, reviewer: task.reviewer, model: task.model, variant: task.variant, chunk: task.chunk_index, sample: task.sample_index, skip: task.skip_reason ?? null })),
    calls, instanceCount: result.instances?.length, taskCounts: result.task_counts,
    affinity: review.cacheAffinityKey("fixture-run", "fixture/reviewer", "medium"),
  };
}
