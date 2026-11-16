import { expect, test } from "bun:test";
import { ConfigSchema } from "../src/config.ts";
import { parseUnifiedDiff } from "../src/input/git.ts";
import {
  DEEP_PROFILE,
  QUICK_PROFILE,
  STANDARD_PROFILE,
  TRIAGE_PROFILE,
  exceedsSourceSampleThreshold,
  explicitReviewOverrides,
  resolveProfile,
  reviewInputSize,
} from "../src/profile.ts";
import type { RiskReport } from "../src/types.ts";

const highEntry = (file: string, fan_in = 5, flows: string[] = []): RiskReport["entries"][number] => ({
  file,
  symbol: "s",
  fan_in,
  flows,
  has_test: "unknown",
  priority: "high",
});
const risk = (
  high: number,
  {
    status = "ok",
    fanIn = 5,
    flows = [],
  }: { status?: RiskReport["status"]; fanIn?: number; flows?: string[] } = {},
): RiskReport => ({
  entries: Array.from({ length: high }, (_, i) => highEntry(`f${i}.ts`, fanIn, flows)),
  summary: "",
  status,
});
const sizedInput = (files: number, diffLines: number) => ({
  changed_files: Array.from({ length: files }, (_item, i) => `f${i}.ts`),
  hunks: [
    {
      file: "a.ts",
      text: Array.from({ length: diffLines }, () => "+x").join("\n"),
      new_start: 1,
      new_lines: 1,
      added_lines: [1],
    },
  ],
});

test("reviewInputSize counts every added and deleted hunk body record", () => {
  const hunks = parseUnifiedDiff(
    [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,4 +1,4 @@",
      " context",
      "-old",
      "--old",
      "---old",
      "+new",
      "++new",
      "+++new",
      "\\ No newline at end of file",
    ].join("\n"),
  );
  expect(reviewInputSize({ changed_files: ["a.ts"], hunks })).toEqual({ files: 1, diffLines: 6 });
});

test.each(["+", "++", "+++", "-", "--", "---"])(
  "source sample threshold counts %s body records at 800 and 801 lines",
  (prefix) => {
    for (const count of [800, 801]) {
      const additions = prefix.startsWith("+") ? count : 0;
      const deletions = prefix.startsWith("-") ? count : 0;
      const hunks = parseUnifiedDiff(
        [
          "diff --git a/a.ts b/a.ts",
          "--- a/a.ts",
          "+++ b/a.ts",
          `@@ -1,${deletions} +1,${additions} @@`,
          ...Array.from({ length: count }, () => `${prefix}value`),
        ].join("\n"),
      );
      expect(
        exceedsSourceSampleThreshold(
          { changed_files: ["a.ts"], hunks },
          { "a.ts": "source" },
          STANDARD_PROFILE,
        ),
      ).toBe(count > 800);
    }
  },
);

test("source sample threshold shares strict scoped file/line accounting (§39/§55)", () => {
  const input = {
    changed_files: ["a.ts", "b.ts", "docs.md"],
    hunks: [
      { file: "a.ts", text: "@@ -1 +1 @@\n-old\n+new", new_start: 1, new_lines: 1, added_lines: [1] },
      { file: "docs.md", text: "+doc\n".repeat(1000), new_start: 1, new_lines: 1000, added_lines: [1] },
    ],
  };
  const classifications = { "a.ts": "source", "b.ts": "source", "docs.md": "docs" };
  const limits = { chunk_max_files: 2, chunk_max_lines: 2 };
  expect(exceedsSourceSampleThreshold(input, classifications, limits)).toBe(false);
  expect(exceedsSourceSampleThreshold(input, classifications, { ...limits, chunk_max_files: 1 })).toBe(true);
  expect(exceedsSourceSampleThreshold(input, classifications, { ...limits, chunk_max_lines: 1 })).toBe(true);
  expect(
    exceedsSourceSampleThreshold(
      input,
      classifications,
      { ...limits, chunk_max_files: 1 },
      new Set(["a.ts"]),
    ),
  ).toBe(false);
  expect(
    exceedsSourceSampleThreshold(
      input,
      classifications,
      { ...limits, chunk_max_files: 1 },
      new Set(["a.ts", "b.ts"]),
    ),
  ).toBe(true);
});

test("built-in profiles match design values", () => {
  expect(STANDARD_PROFILE).toEqual({
    reviewers: ["correctness", "guidelines"],
    samples: 1,
    chunk_max_files: 12,
    chunk_max_lines: 800,
    max_tool_reads: 25,
    verifier_effort: "low",
    correctness_model: "correctness",
    verify: true,
  });
  expect(DEEP_PROFILE).toEqual({
    reviewers: ["correctness", "guidelines", "security"],
    samples: { correctness: 2, guidelines: 1, security: 1 },
    chunk_max_files: 6,
    chunk_max_lines: 400,
    max_tool_reads: 50,
    verifier_effort: "medium",
    correctness_model: "correctness",
    verify: true,
  });
  expect(QUICK_PROFILE).toEqual({
    reviewers: ["correctness"],
    samples: 1,
    chunk_max_files: 30,
    chunk_max_lines: 2500,
    max_tool_reads: 8,
    verifier_effort: "low",
    correctness_model: "correctness_tests",
    verify: true,
  });
  expect(TRIAGE_PROFILE).toEqual({ ...QUICK_PROFILE, max_tool_reads: 0, verify: false });
});

test("quick and triage resolve with custom model and verifier defaults", () => {
  const config = ConfigSchema.parse({ profiles: { custom: {} } });
  expect(resolveProfile({ config, cliProfile: "quick" })).toMatchObject({
    name: "quick",
    correctness_model: "correctness_tests",
    verify: true,
  });
  expect(resolveProfile({ config, cliProfile: "triage" })).toMatchObject({
    name: "triage",
    correctness_model: "correctness_tests",
    verify: false,
  });
  expect(resolveProfile({ config, cliProfile: "custom" })).toMatchObject({
    correctness_model: "correctness",
    verify: true,
  });
  const explicit = resolveProfile({
    config: ConfigSchema.parse({
      profiles: { custom: { correctness_model: "correctness_tests", verify: false } },
    }),
    cliProfile: "custom",
  });
  expect(explicit).toMatchObject({ correctness_model: "correctness_tests", verify: false });
});

test("user-defined quick fully shadows the built-in with schema defaults", () => {
  const profile = resolveProfile({
    config: ConfigSchema.parse({ profiles: { quick: { chunk_max_files: 3 } } }),
    cliProfile: "quick",
  });
  expect(profile).toMatchObject({
    reviewers: ["correctness", "guidelines"],
    chunk_max_files: 3,
    chunk_max_lines: 800,
    max_tool_reads: 25,
    correctness_model: "correctness",
    verify: true,
  });
});

test("profile precedence keeps explicit CLI, repo, and global profiles over automatic floors", () => {
  const config = ConfigSchema.parse({
    profiles: { custom: { chunk_max_files: 9 } },
    review: { profile: "custom" },
    repos: [{ path: ".", profile: "standard" }],
  });
  expect(resolveProfile({ config, cliProfile: "standard", risk: risk(2) }).source).toBe("cli");
  const repo = config.repos[0];
  if (!repo) throw new Error("missing repo");
  expect(resolveProfile({ config, repo, risk: risk(2) }).name).toBe("deep");
  expect(
    resolveProfile({
      config: ConfigSchema.parse({
        review: { escalate_on_risk: false, profile: "deep" },
        repos: [{ path: ".", profile: "standard" }],
      }),
      repo,
      risk: risk(2),
    }).name,
  ).toBe("standard");
  expect(resolveProfile({ config: ConfigSchema.parse({ review: { profile: "deep" } }) }).source).toBe(
    "global",
  );
});
test("local risk retains deep escalation and CLI deep exact", () => {
  const config = ConfigSchema.parse({});
  expect(resolveProfile({ config, risk: risk(1), input: sizedInput(20, 1500) }).name).toBe("deep");
  expect(resolveProfile({ config, risk: risk(1), input: sizedInput(21, 1) }).reason).toBe(
    "deep skipped: diff too large (21 files / 1 lines)",
  );
  expect(resolveProfile({ config, risk: risk(1), input: sizedInput(1, 1501) }).reason).toBe(
    "deep skipped: diff too large (1 files / 1501 lines)",
  );
  expect(
    resolveProfile({ config, cliProfile: "deep", risk: risk(1), input: sizedInput(99, 9999) }).name,
  ).toBe("deep");
  expect(
    resolveProfile({ config, cliProfile: "deep", risk: risk(1), input: sizedInput(99, 9999) }).reason,
  ).toBe("selected by cli: deep; high risk entries: 1");
});

test("risk escalation eligibility gates are exact", () => {
  const cases = [
    {
      name: "partial high",
      input: { risk: risk(1, { status: "partial" }), provider: "git" },
      reason: "escalation: not eligible (risk partial, provider git)",
    },
    {
      name: "unavailable high",
      input: { risk: risk(1, { status: "unavailable" }), provider: "gitnexus" },
      reason: "escalation: not eligible (risk unavailable, provider gitnexus)",
    },
    {
      name: "unknown fan-in",
      input: { risk: risk(1, { fanIn: -1 }) },
      reason: "selected by global: standard; high risk entries: 1",
    },
    {
      name: "fan-in threshold boundary",
      input: { risk: risk(1, { fanIn: 5 }) },
      reason: "escalated by risk: 1 entry with fan_in >= 5",
    },
    {
      name: "three flows",
      input: { risk: risk(1, { fanIn: -1, flows: ["a", "b", "c"] }) },
      reason: "escalated by risk: 1 entry with >= 3 flows",
    },
    {
      name: "mixed evidence",
      input: {
        risk: {
          ...risk(2),
          entries: [highEntry("f0.ts"), highEntry("f1.ts", -1, ["a", "b", "c"])],
        },
      },
      reason: "escalated by risk: 2 entries with fan_in >= 5 or >= 3 flows",
    },
    {
      name: "custom threshold",
      input: {
        config: ConfigSchema.parse({ review: { escalate_fan_in: 7 } }),
        risk: risk(1, { fanIn: 7 }),
      },
      reason: "escalated by risk: 1 entry with fan_in >= 7",
    },
    {
      name: "disabled",
      input: { config: ConfigSchema.parse({ review: { escalate_on_risk: false } }), risk: risk(1) },
      reason: "selected by global: standard; high risk entries: 1",
    },
    {
      name: "CLI override",
      input: { cliProfile: "standard", risk: risk(1) },
      reason: "selected by cli: standard; high risk entries: 1",
    },
    {
      name: "size guard",
      input: { risk: risk(1), input: sizedInput(21, 1) },
      reason: "deep skipped: diff too large (21 files / 1 lines)",
    },
  ];
  for (const { name, input, reason } of cases) {
    const resolved = resolveProfile({ config: ConfigSchema.parse({}), ...input });
    expect(resolved.reason, name).toBe(reason);
  }
});

test("escalate_fan_in defaults, accepts custom values, and rejects invalid values", () => {
  expect(ConfigSchema.parse({}).review.escalate_fan_in).toBe(5);
  expect(ConfigSchema.parse({ review: { escalate_fan_in: 9 } }).review.escalate_fan_in).toBe(9);
  expect(() => ConfigSchema.parse({ review: { escalate_fan_in: 0 } })).toThrow();
  expect(() => ConfigSchema.parse({ review: { escalate_fan_in: 10_001 } })).toThrow();
});

test("explicit overrides win even when equal to standard default", () => {
  const raw = {
    review: {
      profile: "deep",
      samples: 1,
      chunk_max_files: 12,
      max_tool_reads: 25,
      reviewers: ["correctness"],
    },
  };
  const effective = resolveProfile({
    config: ConfigSchema.parse(raw),
    explicitReviewOverrides: explicitReviewOverrides(raw),
  });
  expect(effective.name).toBe("deep");
  expect(effective.samples.correctness).toBe(1);
  expect(effective.chunk_max_files).toBe(12);
  expect(effective.max_tool_reads).toBe(25);
  expect(effective.reviewers).toEqual(["correctness"]);
});

test("configured built-in profile names override built-ins", () => {
  const effective = resolveProfile({
    config: ConfigSchema.parse({
      profiles: { deep: { samples: 3 } },
      review: { profile: "deep" },
    }),
  });
  expect(effective.samples.correctness).toBe(3);
});

test("selected profile max_tool_reads retains profile-level provenance", () => {
  const config = ConfigSchema.parse({
    profiles: { standard: { max_tool_reads: 31 }, careful: { max_tool_reads: 37 } },
    profile_explicit_overrides: {
      standard: ["max_tool_reads"],
      careful: ["max_tool_reads"],
    },
    review: { profile: "standard" },
  });
  const standard = resolveProfile({ config });
  const careful = resolveProfile({ config, cliProfile: "careful" });
  expect(standard).toMatchObject({ name: "standard", max_tool_reads: 31, max_tool_reads_explicit: true });
  expect(careful).toMatchObject({ name: "careful", max_tool_reads: 37, max_tool_reads_explicit: true });
});

test("sample provenance distinguishes defaults from user configuration", () => {
  expect(resolveProfile({ config: ConfigSchema.parse({}) }).samples_explicit).toBe(false);
  expect(
    resolveProfile({
      config: ConfigSchema.parse({ review: { samples: 2 }, review_explicit_overrides: ["samples"] }),
    }).samples_explicit,
  ).toBe(true);
  expect(
    resolveProfile({
      config: ConfigSchema.parse({
        profiles: { careful: { samples: 3 } },
        profile_explicit_overrides: { careful: ["samples"] },
      }),
      cliProfile: "careful",
    }).samples_explicit,
  ).toBe(true);
});

test("schema parse defaults explicit overrides to empty", () => {
  expect(ConfigSchema.parse({}).review_explicit_overrides).toEqual([]);
});

test("risk escalation keeps explicit reviewers even when matching defaults", () => {
  const config = ConfigSchema.parse({
    review: { reviewers: ["correctness", "guidelines"] },
    review_explicit_overrides: ["reviewers"],
  });
  expect(resolveProfile({ config, risk: risk(1) }).reviewers).toEqual(["correctness", "guidelines"]);
});

test("explicit max_tool_reads override survives risk escalation", () => {
  const config = ConfigSchema.parse({
    review: { max_tool_reads: 25 },
    review_explicit_overrides: ["max_tool_reads"],
  });
  expect(resolveProfile({ config, risk: risk(1) }).max_tool_reads).toBe(25);
});

test("deep forces full test review while standard preserves policy", () => {
  expect(
    resolveProfile({ config: ConfigSchema.parse({ review: { profile: "deep", review_tests: "skip" } }) })
      .review_tests,
  ).toBe("full");
  expect(
    resolveProfile({ config: ConfigSchema.parse({ review: { review_tests: "skip" } }) }).review_tests,
  ).toBe("skip");
  expect(resolveProfile({ config: ConfigSchema.parse({}) }).review_tests).toBe("cheap");
});

test("resolves engine and reviewer task limits", () => {
  const engine = resolveProfile({
    config: ConfigSchema.parse({ engine: { task_timeout_ms: 123, max_turns: 17 } }),
  });
  expect(engine.task_timeout_ms).toEqual({ correctness: 123, guidelines: 123, security: 123 });
  expect(engine.max_turns).toEqual({ correctness: 17, guidelines: 17, security: 17 });

  const reviewer = resolveProfile({
    config: ConfigSchema.parse({
      engine: { task_timeout_ms: 123, max_turns: 17 },
      review: { task_timeout_ms: { correctness: 321 }, max_turns: { correctness: 29 } },
    }),
  });
  expect(reviewer.task_timeout_ms).toEqual({ correctness: 321, guidelines: 123, security: 123 });
  expect(reviewer.max_turns).toEqual({ correctness: 29, guidelines: 17, security: 17 });
});

test("automatic ladder keeps CLI exact, uses quick polling, risk standard, and security deep", () => {
  const config = ConfigSchema.parse({ repos: [{ path: ".", security_paths: ["apps/admin/**"] }] });
  const repo = config.repos[0];
  if (!repo) throw new Error("missing repo");
  expect(
    resolveProfile({
      config,
      repo,
      cliProfile: "triage",
      automatic: true,
      ladder: true,
      risk: risk(1),
      securityFiles: ["apps/admin/a.ts"],
    }).name,
  ).toBe("triage");
  expect(resolveProfile({ config, repo, automatic: true }).name).toBe("quick");
  expect(resolveProfile({ config, repo, automatic: true, ladder: true, risk: risk(1) }).name).toBe(
    "standard",
  );
  expect(
    resolveProfile({
      config,
      repo,
      automatic: true,
      ladder: true,
      risk: risk(1, { status: "unavailable" }),
      securityFiles: ["apps/admin/a.ts"],
    }).name,
  ).toBe("deep");
  expect(
    resolveProfile({
      config,
      repo,
      automatic: true,
      ladder: true,
      risk: risk(1),
      input: sizedInput(21, 1),
      securityFiles: ["apps/admin/a.ts"],
    }).name,
  ).toBe("standard");
  expect(
    resolveProfile({ config, repo, automatic: true, ladder: true, securityFiles: ["ignored/a.ts"] }).name,
  ).toBe("quick");
});

test("security ladder matches trusted backslash patterns", () => {
  const config = ConfigSchema.parse({ repos: [{ path: ".", security_paths: ["apps\\admin\\**"] }] });
  const repo = config.repos[0];
  if (!repo) throw new Error("missing repo");
  expect(resolveProfile({ config, repo, ladder: true, securityFiles: ["apps/admin/a.ts"] }).name).toBe(
    "deep",
  );
});

test("PR ladder reports only actionable risk diagnostics and bounded oversized security", () => {
  const security_paths = [`${"a".repeat(121)}**`];
  const config = ConfigSchema.parse({
    review: { profile: "standard" },
    repos: [{ path: ".", security_paths }],
  });
  const repo = config.repos[0];
  if (!repo) throw new Error("missing repo");
  const file = `${"a".repeat(121)}x`;
  const oversized = resolveProfile({
    config,
    repo,
    ladder: true,
    input: sizedInput(21, 1),
    securityFiles: [file],
  });
  expect(oversized).toMatchObject({ name: "standard", source: "security" });
  expect(oversized.reason).toBe("security deep skipped: diff too large (21 files / 1 lines)");
  const customConfig = ConfigSchema.parse({
    profiles: { custom: {} },
    repos: [{ path: ".", profile: "custom", security_paths }],
  });
  const customRepo = customConfig.repos[0];
  if (!customRepo) throw new Error("missing custom repo");
  expect(
    resolveProfile({
      config: customConfig,
      repo: customRepo,
      ladder: true,
      input: sizedInput(21, 1),
      securityFiles: [file],
    }),
  ).toMatchObject({
    name: "custom",
    source: "security",
    reason: "security deep skipped: diff too large (21 files / 1 lines)",
  });
  const matched = resolveProfile({ config, repo, ladder: true, securityFiles: [file] });
  expect(matched.name).toBe("deep");
  expect(matched.reason).toBe(`security path: ${"a".repeat(120)} (1 files)`);
  expect(
    resolveProfile({
      config,
      repo,
      cliProfile: "deep",
      ladder: true,
      input: sizedInput(21, 1),
      securityFiles: [file],
    }).source,
  ).toBe("cli");
  expect(
    resolveProfile({ config, ladder: true, risk: risk(1, { status: "partial" }), provider: "git" }).reason,
  ).toBe("selected by global: standard; high risk entries: 1");
  const quick = resolveProfile({
    config: ConfigSchema.parse({}),
    ladder: true,
    automatic: true,
    risk: risk(1, { status: "partial" }),
    provider: "git",
  });
  expect(quick.reason).toBe("escalation: not eligible (risk partial, provider git)");
});
