import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import {
  ConfigSchema,
  RepoSchema,
  applyRepoRuntimeOverrides,
  defaultConfigPath,
  effectiveReviewTests,
  loadConfig,
  repoRuntimeOverrides,
  resolveRepoRuntimeConfig,
} from "../src/config.ts";
import { canonicalPath } from "../src/path.ts";
import { defaultDirectRunnerOptions } from "../src/runner/direct.ts";
import { createRunner } from "../src/runner/routing.ts";
import { normalizeToolPolicy } from "../src/tools/policy.ts";

describe("config", () => {
  test("repository runtime overrides cannot select Codex endpoints, credentials or host context", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-repo-policy-"));
    try {
      await writeFile(
        join(root, ".revu.yaml"),
        "revu:\n  profile: standard\n  auth_file: /repository/token.json\n  context: { kind: owner-local }\n  localOnly: true\n  engine: { direct: { endpoints: { chatgpt: { transport: openai-codex } } } }\n",
      );
      expect((await repoRuntimeOverrides(root)).overrides).toEqual({ profile: "standard" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test("Codex endpoint is strict and independent of API URL/key policy", () => {
    const parseEndpoint = (extra: Record<string, unknown> = {}) =>
      ConfigSchema.parse({
        engine: {
          direct: {
            endpoints: { chatgpt: { transport: "openai-codex", ...extra } },
            models: { "openai/**": "chatgpt" },
          },
        },
      }).engine.direct?.endpoints.chatgpt;
    expect(parseEndpoint()).toEqual({
      transport: "openai-codex",
      auth_file: "~/.config/revu/auth/openai-codex.json",
      max_concurrency: 2,
      request_timeout_ms: 300000,
      reasoning_effort: false,
    });
    for (const max_concurrency of [0, 33, 1.5]) expect(() => parseEndpoint({ max_concurrency })).toThrow();
    for (const max_concurrency of [1, 32])
      expect(parseEndpoint({ max_concurrency })).toMatchObject({ max_concurrency });
    for (const key of ["base_url", "api_key_env", "access", "refresh", "accountId", "localOnly", "context"])
      expect(() => parseEndpoint({ [key]: "secret" })).toThrow();
    expect(parseEndpoint({ model_map: { "openai/alias": "gpt-5.1-codex-max" } })?.model_map).toEqual({
      "openai/alias": "gpt-5.1-codex-max",
    });
  });
  test("empty config keeps old defaults plus standard profile knobs", () => {
    const cfg = ConfigSchema.parse({});
    expect(cfg.review.max_comments).toBe(10);
    expect(cfg.review.reviewers).toEqual(["correctness", "guidelines"]);
    expect(cfg.review.profile).toBe("standard");
    expect(cfg.review.security_mode).toBe("separate");
    expect(cfg.review.escalate_on_risk).toBe(true);
    expect(cfg.review.max_parallel).toBe(3);
    expect(cfg.review.agents_md_rules).toBe(true);
    expect(cfg.review.escalate_max_files).toBe(20);
    expect(cfg.review.escalate_max_diff_lines).toBe(1500);
    expect(cfg.review.max_planned_runs).toBe(40);
    expect(cfg.review.delta_classes).toBe(false);
    expect(cfg.review.ignore).toContain("**/*.map");
    expect(cfg.review_explicit_overrides).toEqual([]);
    expect(cfg.models.correctness.startsWith("openai/")).toBe(true);
    expect(cfg.github).toEqual({ auth: "gh", private_key_path: "~/.config/revu/app.pem", installations: {} });
    expect(cfg.output).toEqual({ footer: true, footer_url: "", footer_label: "" });
    expect(cfg.tui).toEqual({ theme: "default", variant: "auto", syntax_downloads: true });
  });

  test("defaults, validates, and trims per-repo scan settings", () => {
    expect(ConfigSchema.parse({ repos: [{ path: "." }] }).repos[0]).toMatchObject({
      scan: false,
      scan_interval_minutes: 1440,
      scan_issues: false,
      scan_close_resolved: true,
    });
    expect(
      ConfigSchema.parse({
        repos: [
          {
            path: ".",
            scan: true,
            scan_interval_minutes: 43_200,
            scan_issues: true,
            scan_fallback_owner: " octocat ",
            scan_close_resolved: false,
          },
        ],
      }).repos[0],
    ).toMatchObject({
      scan: true,
      scan_interval_minutes: 43_200,
      scan_issues: true,
      scan_fallback_owner: "octocat",
      scan_close_resolved: false,
    });
    for (const scan_interval_minutes of [0, -1, 1.5, 43_201])
      expect(() => ConfigSchema.parse({ repos: [{ path: ".", scan_interval_minutes }] })).toThrow();
    for (const scan_fallback_owner of ["", "   ", "-owner", "a".repeat(40)])
      expect(() => ConfigSchema.parse({ repos: [{ path: ".", scan_fallback_owner }] })).toThrow();
  });

  test("defaults and validates trusted fixer config", () => {
    const cfg = ConfigSchema.parse({});
    expect(cfg.fix).toEqual({
      max_files: 20,
      max_diff_bytes: 65_536,
      timeout_ms: 900_000,
      verify_timeout_ms: 600_000,
      max_cost_usd: 2,
    });
    expect(RepoSchema.parse({ path: "." })).toMatchObject({
      fix_agent: false,
      fix_branch_prefix: "revu/fix",
      fix_verify: "",
    });
    expect(ConfigSchema.parse({ models: { fixer: "openai/gpt-5.6-terra" } }).models.fixer).toBe(
      "openai/gpt-5.6-terra",
    );
    expect(() => ConfigSchema.parse({ fix: { max_files: 0 } })).toThrow();
    expect(() => ConfigSchema.parse({ fix: { timeout_ms: 1_800_001 } })).toThrow();
    for (const prefix of ["revu/fix", "a".repeat(79)])
      expect(RepoSchema.parse({ path: ".", fix_branch_prefix: prefix }).fix_branch_prefix).toBe(prefix);
    for (const prefix of [
      "revu/fix/",
      "revu//fix",
      "revu/.fix",
      "revu/fix.lock",
      "revu/fix.",
      "revu/../fix",
      "a".repeat(80),
    ])
      expect(() => RepoSchema.parse({ path: ".", fix_branch_prefix: prefix })).toThrow();
  });

  test("defaults, validates, deduplicates, and strips unknown documentation config", () => {
    expect(ConfigSchema.parse({}).documentation).toEqual({ enabled: false, packages: [] });
    expect(ConfigSchema.parse({ documentation: { enabled: false } }).documentation).toEqual({
      enabled: false,
      packages: [],
    });
    const cfg = ConfigSchema.parse({
      documentation: {
        enabled: true,
        packages: ["zod", "foo-bar", "lodash", "zod"],
        api_key: "secret",
        endpoint: "https://bad",
      },
    });
    expect(cfg.documentation).toEqual({ enabled: true, packages: ["zod", "foo-bar", "lodash"] });
    expect(JSON.stringify(cfg.documentation)).not.toContain("secret");
    expect(JSON.stringify(cfg.documentation)).not.toContain("https://bad");
    expect(
      ConfigSchema.parse({ documentation: { packages: ["a".repeat(214)] } }).documentation.packages,
    ).toEqual(["a".repeat(214)]);
    const invalidPackages = [
      ["@scope/package"],
      ["name/version"],
      Array.from({ length: 21 }, (_, i) => `pkg-${i}`),
      ["~foo"],
      ["foo~bar"],
      ["a".repeat(215)],
    ];
    for (const packages of invalidPackages)
      expect(() => ConfigSchema.parse({ documentation: { packages } })).toThrow();
  });

  test("defaults and validates trusted checks config only", async () => {
    expect(ConfigSchema.parse({}).checks).toEqual({ secrets: true, config_syntax: true, osv_packages: [] });
    expect(
      ConfigSchema.parse({
        checks: { secrets: false, config_syntax: false, osv_packages: ["zod", "@scope/pkg", "zod"] },
      }).checks,
    ).toEqual({ secrets: false, config_syntax: false, osv_packages: ["zod", "@scope/pkg"] });
    const invalid = [
      "",
      ".pkg",
      "_pkg",
      "Uppercase",
      "@scope/Uppercase",
      "@scope",
      "@/pkg",
      "@scope/",
      "name/version",
      "../pkg",
      "https://npmjs.com/pkg",
      "pkg@1",
      "pkg name",
      "@scope//pkg",
      "a".repeat(215),
    ];
    for (const osv_packages of invalid.map((name) => [name]))
      expect(() => ConfigSchema.parse({ checks: { osv_packages } })).toThrow();
    expect(() =>
      ConfigSchema.parse({ checks: { osv_packages: Array.from({ length: 101 }, (_, i) => `pkg-${i}`) } }),
    ).toThrow();
    expect(() => ConfigSchema.parse({ checks: { osv_enabled: true } })).toThrow();
    const schema = (await Bun.file(new URL("../docs/revu.schema.json", import.meta.url)).json()) as {
      not: unknown;
      properties: { revu: { properties: Record<string, unknown> } };
    };
    expect(schema.not).toEqual({ required: ["checks"] });
    expect(schema.properties.revu.properties).not.toHaveProperty("checks");
    expect(schema.properties.revu.properties.agents).toMatchObject({ type: "array" });
    expect(schema.properties.revu.properties).not.toHaveProperty("fix_agent");
    expect(schema.properties.revu.properties).not.toHaveProperty("fix_branch_prefix");
    expect(schema.properties.revu.properties).not.toHaveProperty("fix_verify");
  });

  test("tracks literal global profile presence and rejects unsafe security paths", async () => {
    expect(ConfigSchema.parse({}).review_profile_explicit).toBe(false);
    expect(ConfigSchema.parse({ review: { profile: "deep" } }).review_profile_explicit).toBe(true);
    for (const security_paths of [[""], ["/etc/**"], ["C:\\temp/**"], ["!apps/**"], ["apps/../admin/**"]])
      expect(() => ConfigSchema.parse({ repos: [{ path: ".", security_paths }] })).toThrow();
  });

  test("derives and preserves explicit global profile provenance", () => {
    const implicit = ConfigSchema.parse({});
    expect(implicit.review_profile_explicit).toBe(false);
    expect(ConfigSchema.parse(implicit).review_profile_explicit).toBe(false);
    const explicit = ConfigSchema.parse({ review: { profile: "standard" } });
    expect(explicit.review_profile_explicit).toBe(true);
    expect(ConfigSchema.parse(explicit).review_profile_explicit).toBe(true);
    expect(ConfigSchema.parse({ review_profile_explicit: true }).review_profile_explicit).toBe(false);
  });

  test("validates runtime timeout and turn caps", () => {
    expect(ConfigSchema.parse({}).engine.task_timeout_ms).toBe(300_000);
    expect(ConfigSchema.parse({ engine: { max_turns: 7 } }).engine.max_turns).toBe(7);
    expect(ConfigSchema.parse({ review: { max_turns: { security: 3 } } }).review.max_turns?.security).toBe(3);
    expect(() => ConfigSchema.parse({ engine: { task_timeout_ms: 0 } })).toThrow();
    expect(() => ConfigSchema.parse({ engine: { max_turns: 501 } })).toThrow();
  });

  test("keeps Direct defaults and validates direct endpoints", async () => {
    expect(ConfigSchema.parse({}).engine).toMatchObject({
      default_backend: "direct",
      routes: {},
    });

    const httpsEndpoint = {
      transport: "openai-compatible",
      base_url: "https://api.example.test/v1",
      api_key_env: "EXAMPLE_API_KEY",
      model_map: { "example/*": "example-model" },
      provider_pin: { "example/*": ["Example"] },
      prompt_cache_key: true,
      reasoning_effort: true,
      provider_routing: true,
    };
    const https = ConfigSchema.parse({
      engine: {
        default_backend: "direct",
        direct: { endpoints: { example: httpsEndpoint }, models: { "openai/**": "example" } },
      },
    }).engine;
    expect(https.direct?.endpoints.example).toMatchObject({ ...httpsEndpoint, request_timeout_ms: 120_000 });

    const maxEndpointName = "a".repeat(255);
    expect(
      ConfigSchema.parse({
        engine: {
          default_backend: "direct",
          direct: {
            endpoints: { [maxEndpointName]: httpsEndpoint },
            models: { "openai/**": maxEndpointName },
          },
        },
      }).engine.direct?.endpoints[maxEndpointName],
    ).toMatchObject(httpsEndpoint);
    const tooLongEndpointName = "a".repeat(256);
    expect(() =>
      ConfigSchema.parse({
        engine: {
          direct: {
            endpoints: { [tooLongEndpointName]: httpsEndpoint },
            models: { "openai/**": tooLongEndpointName },
          },
        },
      }),
    ).toThrow();

    expect(
      ConfigSchema.parse({
        engine: {
          direct: {
            endpoints: { local: { transport: "openai-compatible", base_url: "http://127.0.0.2/v1" } },
            models: { "local/*": "local" },
          },
        },
      }).engine.direct?.endpoints.local,
    ).not.toHaveProperty("api_key_env");
    expect(
      ConfigSchema.parse({
        engine: {
          direct: {
            endpoints: { local: { transport: "openai-compatible", base_url: "http://[::1]:11434/v1" } },
            models: { "local/*": "local" },
          },
        },
      }).engine.direct?.endpoints.local,
    ).toMatchObject({ base_url: "http://[::1]:11434/v1" });
    const malformed = ConfigSchema.safeParse({
      engine: { direct: { endpoints: { malformed: { ...httpsEndpoint, base_url: "not a URL" } } } },
    });
    expect(malformed.success).toBe(false);

    for (const endpoints of [
      { "Bad Name": httpsEndpoint },
      { remote: { ...httpsEndpoint, base_url: "http://api.example.test/v1" } },
      { remote: { ...httpsEndpoint, base_url: "http://localhost.evil:11434/v1" } },
      { remote: { ...httpsEndpoint, base_url: "http://2130706433/v1" } },
      { remote: { ...httpsEndpoint, base_url: "http://0x7f000001/v1" } },
      { remote: { ...httpsEndpoint, base_url: "http://0177.0.0.1/v1" } },
      { remote: { ...httpsEndpoint, base_url: "http://127.1/v1" } },
      { remote: { ...httpsEndpoint, base_url: "http://127.00.0.1/v1" } },
      { remote: { ...httpsEndpoint, base_url: "https://key@api.example.test/v1" } },
      { remote: { ...httpsEndpoint, base_url: "https://api.example.test/v1?query" } },
      { remote: { ...httpsEndpoint, base_url: "https://api.example.test/v1#fragment" } },
      { remote: { ...httpsEndpoint, api_key_env: "bad-key" } },
      { remote: { transport: "openai-compatible", base_url: "https://api.example.test/v1" } },
      { remote: { transport: "openai-compatible", base_url: "HTTPS://api.example.test/v1" } },
      { remote: { ...httpsEndpoint, transport: "anthropic" } },
      { remote: { ...httpsEndpoint, unknown: true } },
    ])
      expect(() => ConfigSchema.parse({ engine: { direct: { endpoints } } })).toThrow();
    expect(() => ConfigSchema.parse({ engine: { direct: { unknown: true } } })).toThrow();
    expect(() =>
      ConfigSchema.parse({
        engine: { direct: { endpoints: { remote: httpsEndpoint }, models: { "example/*": "missing" } } },
      }),
    ).toThrow(/unknown endpoint/);
    expect(() => ConfigSchema.parse({ engine: { default_backend: "direct" } })).not.toThrow();
    expect(() => ConfigSchema.parse({ engine: { routes: { "openai/**": "direct" } } })).not.toThrow();
    expect((await createRunner(ConfigSchema.parse({})).check()).ok).toBe(false);
    const directDefault = {
      engine: {
        default_backend: "direct",
        direct: {
          endpoints: { local: { transport: "openai-compatible", base_url: "http://127.0.0.1:4444" } },
          models: { "openai/**": "local" },
        },
      },
    };
    const pinnedClassifier = { fixer: "private/fixer", classifier: "private/classifier" };
    expect(
      ConfigSchema.parse({ ...directDefault, review: { gate: "off" }, models: pinnedClassifier }).models
        .fixer,
    ).toBe("private/fixer");
    expect(
      (await createRunner(ConfigSchema.parse({ ...directDefault, models: pinnedClassifier })).check()).ok,
    ).toBe(false);
    expect(
      ConfigSchema.parse({
        ...directDefault,
        review: { gate: "on" },
        models: { classifier: "private/classifier", gate: "openai/gate" },
      }).models.gate,
    ).toBe("openai/gate");
    for (const models of [
      { correctness: "private/reviewer" },
      { verifier: "private/verifier" },
      { gate: "private/gate" },
    ])
      expect((await createRunner(ConfigSchema.parse({ ...directDefault, models })).check()).ok).toBe(false);

    const dir = await mkdtemp(join(tmpdir(), "revu-config-"));
    try {
      const path = join(dir, "config.toml");
      await writeFile(
        path,
        '[engine]\ndefault_backend = "direct"\n\n[engine.direct.endpoints.example]\ntransport = "openai-compatible"\nbase_url = "https://api.example.test/v1"\napi_key_env = "EXAMPLE_API_KEY"\n\n[engine.direct.models]\n"openai/**" = "example"\n',
      );
      expect((await loadConfig(path)).engine.default_backend).toBe("direct");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("validates strict Anthropic direct endpoints", () => {
    const anthropic = {
      transport: "anthropic" as const,
      base_url: "https://api.anthropic.test/v1",
      api_key_env: "ANTHROPIC_API_KEY",
      max_tokens: 20_000,
    };
    const parse = (endpoint: unknown) =>
      ConfigSchema.parse({
        engine: { direct: { endpoints: { anthropic: endpoint }, models: { "anthropic/**": "anthropic" } } },
      }).engine.direct?.endpoints.anthropic;

    expect(parse(anthropic)).toMatchObject({
      ...anthropic,
      request_timeout_ms: 120_000,
      thinking: false,
      thinking_budgets: { low: 1_024, medium: 4_096, high: 16_384 },
    });
    const loopback = parse({
      transport: "anthropic",
      base_url: "http://127.0.0.1:11434",
      max_tokens: 20_000,
    });
    expect(loopback).toMatchObject({ max_tokens: 20_000 });
    expect(loopback).not.toHaveProperty("api_key_env");
    expect(
      parse({
        ...anthropic,
        thinking: true,
        thinking_budgets: { low: 1_024, medium: 2_048, high: 8_192 },
      }),
    ).toMatchObject({ thinking_budgets: { low: 1_024, medium: 2_048, high: 8_192 } });
    expect(
      parse({
        ...anthropic,
        thinking: true,
        thinking_budgets: { low: 1_024, medium: 19_999, high: 8_192 },
      }),
    ).toMatchObject({ thinking_budgets: { low: 1_024, medium: 19_999, high: 8_192 } });

    for (const endpoint of [
      { transport: "anthropic", base_url: "https://api.anthropic.test/v1", max_tokens: 20_000 },
      { ...anthropic, max_tokens: undefined },
      { ...anthropic, max_tokens: 0 },
      { ...anthropic, max_tokens: 32_001 },
      { ...anthropic, max_tokens: 1.5 },
      { ...anthropic, base_url: "not a URL" },
      { ...anthropic, transport: "unknown" },
      { ...anthropic, provider_pin: { "anthropic/*": ["Anthropic"] } },
      { ...anthropic, prompt_cache_key: true },
      { ...anthropic, reasoning_effort: true },
      { ...anthropic, provider_routing: true },
      { ...anthropic, unknown: true },
    ])
      expect(() => parse(endpoint)).toThrow();
    for (const endpoint of [
      { ...anthropic, thinking: true, thinking_budgets: { low: 20_000, medium: 2_048, high: 8_192 } },
      { ...anthropic, thinking: true, thinking_budgets: { low: 1_024, medium: 20_000, high: 8_192 } },
      { ...anthropic, thinking: true, thinking_budgets: { low: 1_024, medium: 2_048, high: 20_000 } },
      { ...anthropic, thinking_budgets: { low: 1_023, medium: 2_048, high: 8_192 } },
      { ...anthropic, thinking_budgets: { low: 1_024, medium: 1_023, high: 8_192 } },
      { ...anthropic, thinking_budgets: { low: 1_024, medium: 2_048, high: 1_023 } },
      { ...anthropic, thinking_budgets: { low: 1_024.5, medium: 2_048, high: 8_192 } },
      { ...anthropic, thinking_budgets: { low: 1_024, medium: 32_001, high: 8_192 } },
    ])
      expect(() => parse(endpoint)).toThrow();
    expect(
      parse({
        ...anthropic,
        thinking_budgets: { low: 20_000, medium: 20_000, high: 20_000 },
      }),
    ).toMatchObject({ thinking: false });
    expect(() =>
      parse({
        transport: "openai-compatible",
        base_url: "http://127.0.0.1:11434",
        max_tokens: 20_000,
      }),
    ).toThrow();
  });

  test("defaults, merges, and validates reviewer effort independently", () => {
    expect(ConfigSchema.parse({}).review.reviewer_effort).toEqual({
      correctness: "medium",
      guidelines: "low",
      security: "medium",
      maintainability: "medium",
    });
    expect(
      ConfigSchema.parse({ review: { reviewer_effort: { security: "high" } } }).review.reviewer_effort,
    ).toEqual({
      correctness: "medium",
      guidelines: "low",
      security: "high",
      maintainability: "medium",
    });
    expect(
      ConfigSchema.parse({
        review: { reviewer_effort: { correctness: "high", guidelines: "medium", security: "low" } },
      }).review.reviewer_effort,
    ).toEqual({ correctness: "high", guidelines: "medium", security: "low", maintainability: "medium" });
    expect(() => ConfigSchema.parse({ review: { reviewer_effort: { correctness: "invalid" } } })).toThrow();
    expect(() => ConfigSchema.parse({ review: { reviewer_effort: { style: "low" } } })).toThrow();
  });

  test("defaults and validates test review policy", () => {
    expect(ConfigSchema.parse({}).models.correctness_tests).toBe("openai/gpt-5.6-luna");
    expect(ConfigSchema.parse({}).review.review_tests).toBe("cheap");
    expect(ConfigSchema.parse({ review: { review_tests: "skip" } }).review.review_tests).toBe("skip");
    expect(() => ConfigSchema.parse({ review: { review_tests: "bad" } })).toThrow();
    expect(ConfigSchema.parse({}).review.second_sample).toBe("all");
    expect(ConfigSchema.parse({ review: { second_sample: "risk" } }).review.second_sample).toBe("risk");
    expect(() => ConfigSchema.parse({ review: { second_sample: "bad" } })).toThrow();
    expect(ConfigSchema.parse({ review: { security_mode: "lens" } }).review.security_mode).toBe("lens");
    expect(() => ConfigSchema.parse({ review: { security_mode: "bad" } })).toThrow();
    expect(effectiveReviewTests("deep", "skip")).toBe("full");
    for (const profile of ["quick", "triage"])
      for (const policy of ["full", "cheap", "skip"] as const)
        expect(effectiveReviewTests(profile, policy)).toBe(policy);
  });

  test("merges built-in prices beneath strict user prices", () => {
    const deepseek = { input: 0.3, cached_input: 0.006, output: 1.2, cache_write: 0 };
    expect(ConfigSchema.parse({}).prices["deepseek/deepseek-flash"]).toEqual(deepseek);
    expect(
      ConfigSchema.parse({
        prices: {
          "openai/gpt-5.6-terra": { input: 2, cached_input: 0.2, output: 12, cache_write: 2 },
        },
      }).prices,
    ).toMatchObject({
      "deepseek/deepseek-flash": deepseek,
      "openai/gpt-5.6-terra": { input: 2, cached_input: 0.2, output: 12, cache_write: 2 },
    });
    expect(
      ConfigSchema.parse({
        prices: { "deepseek/deepseek-flash": { input: 1, cached_input: 0.1, output: 2, cache_write: 0 } },
      }).prices["deepseek/deepseek-flash"],
    ).toEqual({ input: 1, cached_input: 0.1, output: 2, cache_write: 0 });
    expect(() => ConfigSchema.parse({ prices: { model: { input: -1, output: 1 } } })).toThrow();
    expect(() => ConfigSchema.parse({ prices: { model: { input: 1, output: 1, extra: 1 } } })).toThrow();
  });

  test("default config path falls back to local config dir without env", () => {
    expect(defaultConfigPath({})).toBe(".config/revu/config.toml");
  });

  test("accepts custom profiles, repo profiles, and sample maps", () => {
    const cfg = ConfigSchema.parse({
      profiles: {
        careful: {
          reviewers: ["security"],
          samples: { security: 2 },
          chunk_max_files: 3,
          chunk_max_lines: 200,
          max_tool_reads: 30,
          verifier_effort: "medium",
        },
      },
      review: { profile: "careful", samples: 1, chunk_max_files: 12 },
      repos: [{ path: ".", profile: "careful" }],
    });
    expect(cfg.profiles.careful?.samples).toEqual({ security: 2 });
    expect(cfg.repos[0]?.profile).toBe("careful");
    expect(
      ConfigSchema.parse({
        review: { ignore: [] },
        repos: [{ path: ".", ignore: ["dist/**"], full_hunks: ["spec/**"] }],
      }).review.ignore,
    ).toEqual([]);
  });

  test("accepts cheap built-ins, zero reads, and security paths", () => {
    const cfg = ConfigSchema.parse({
      profiles: { custom: { max_tool_reads: 0, correctness_model: "correctness_tests", verify: false } },
      review: { profile: "quick", max_tool_reads: 0 },
      repos: [{ path: ".", profile: "triage", security_paths: ["apps/admin/**"] }],
    });
    expect(cfg.review.profile).toBe("quick");
    expect(cfg.review.max_tool_reads).toBe(0);
    expect(cfg.profiles.custom).toMatchObject({
      max_tool_reads: 0,
      correctness_model: "correctness_tests",
      verify: false,
    });
    expect(cfg.repos[0]).toMatchObject({ profile: "triage", security_paths: ["apps/admin/**"] });
    expect(ConfigSchema.parse({ repos: [{ path: "." }] }).repos[0]?.security_paths).toEqual([]);
    expect(() => ConfigSchema.parse({ profiles: { bad: { max_tool_reads: -1 } } })).toThrow();
    expect(() => ConfigSchema.parse({ profiles: { bad: { max_tool_reads: 501 } } })).toThrow();
    expect(() => ConfigSchema.parse({ review: { max_tool_reads: 501 } })).toThrow();
  });

  test("loadConfig preserves explicit review override metadata", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-config-"));
    try {
      await Bun.write(
        join(dir, "config.toml"),
        '[review]\nprofile = "standard"\nreviewers = ["correctness", "guidelines"]\nsamples = 1\nchunk_max_files = 12\nmax_tool_reads = 25\n\n[profiles.standard]\nmax_tool_reads = 31\n\n[profiles.careful]\nmax_tool_reads = 37\n',
      );
      const cfg = await loadConfig(join(dir, "config.toml"));
      expect(cfg.review_explicit_overrides).toEqual([
        "samples",
        "chunk_max_files",
        "max_tool_reads",
        "reviewers",
      ]);
      expect(cfg.profile_explicit_overrides).toEqual({
        standard: ["max_tool_reads"],
        careful: ["max_tool_reads"],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects unknown reviewer/profile names and invalid bounded values", () => {
    expect(() => ConfigSchema.parse({ review: { reviewers: ["style"] } })).toThrow();
    expect(() => ConfigSchema.parse({ review: { profile: "missing" } })).toThrow(/unknown review profile/);
    expect(() => ConfigSchema.parse({ repos: [{ path: ".", profile: "missing" }] })).toThrow(
      /unknown repo profile/,
    );
    expect(() => ConfigSchema.parse({ profiles: { bad: { samples: 0 } } })).toThrow();
    expect(() => ConfigSchema.parse({ review: { max_parallel: 16 } })).toThrow();
    expect(() => ConfigSchema.parse({ profiles: { bad: { verifier_effort: "high" } } })).toThrow();
    expect(() => ConfigSchema.parse({ review: { escalate_max_files: 0 } })).toThrow();
    expect(() => ConfigSchema.parse({ review: { escalate_max_diff_lines: 0 } })).toThrow();
    expect(() => ConfigSchema.parse({ review: { max_planned_runs: 0 } })).toThrow();
  });

  test("validates GitHub App auth config without changing gh defaults", () => {
    expect(ConfigSchema.parse({ github: { auth: "gh" } }).github.auth).toBe("gh");
    expect(
      ConfigSchema.parse({ github: { auth: "app", app_id: 123, installations: { "Owner/Repo": 456 } } })
        .github,
    ).toMatchObject({
      auth: "app",
      app_id: 123,
      private_key_path: "~/.config/revu/app.pem",
      installations: { "Owner/Repo": 456 },
    });
    expect(ConfigSchema.parse({ repos: [{ path: ".", authors: ["Owner"] }] }).repos[0]?.authors).toEqual([
      "owner",
    ]);
    expect(() => ConfigSchema.parse({ github: { auth: "app" } })).toThrow(/app_id/);
    expect(() => ConfigSchema.parse({ github: { auth: "app", app_id: 0 } })).toThrow();
    expect(() => ConfigSchema.parse({ github: { auth: "app", app_id: 1, unknown: true } })).toThrow();
    expect(() => ConfigSchema.parse({ github: { installations: { "bad repo": 1 } } })).toThrow(
      /GitHub repo key/,
    );
    expect(() => ConfigSchema.parse({ github: { installations: { "owner/repo": 0 } } })).toThrow();
  });

  test("parses linked repositories and approval modes without changing defaults", () => {
    expect(ConfigSchema.parse({}).github.approve).toBeUndefined();
    for (const approve of ["shadow", "live"] as const)
      expect(ConfigSchema.parse({ github: { approve } }).github.approve).toBe(approve);
    const config = ConfigSchema.parse({ repos: [{ path: "a", linked: ["b"] }, { path: "b" }] });
    expect(config.repos[0]?.linked).toEqual(["b"]);
    expect(config.repos[1]?.linked).toEqual([]);
    expect(() => ConfigSchema.parse({ repos: [{ path: "a", linked: ["b", "b"] }, { path: "b" }] })).toThrow();
    expect(ConfigSchema.parse({ repos: [{ path: "a", linked: ["missing"] }] }).repos[0]?.linked).toEqual([
      "missing",
    ]);
    expect(() => ConfigSchema.parse({ github: { approve: "approve" } })).toThrow();
    expect(
      ConfigSchema.parse({ repos: [{ path: "a", agents: [{ name: "ignored" }] }] }).repos[0],
    ).not.toHaveProperty("agents");
  });

  test("validates canonical linked repository invariants", async () => {
    const home = process.env.HOME ?? tmpdir();
    const owner = await mkdtemp(join(home, "revu-config-owner-"));
    const target = await mkdtemp(join(home, "revu-config-target-"));
    const homePath = (path: string) => `~/${path.slice(home.length + 1)}`;
    const config = join(owner, "config.toml");
    try {
      await writeFile(
        config,
        `[[repos]]\npath = "${owner}"\nlinked = ["${homePath(target)}"]\n\n[[repos]]\npath = "${target}"\n`,
      );
      expect((await loadConfig(config)).repos[0]?.linked).toEqual([await canonicalPath(target)]);
      await writeFile(config, `[[repos]]\npath = "${owner}"\n\n[[repos]]\npath = "${homePath(owner)}"\n`);
      expect((await loadConfig(config)).repos).toHaveLength(2);
      await writeFile(
        config,
        `[[repos]]\npath = "${owner}"\nlinked = ["${target}"]\n\n[[repos]]\npath = "${homePath(owner)}"\n\n[[repos]]\npath = "${target}"\n`,
      );
      await expect(loadConfig(config)).rejects.toThrow(/repos\[1\]\.path duplicates canonical repos\[0\]/);
      await writeFile(config, `[[repos]]\npath = "${owner}"\nlinked = ["${homePath(owner)}"]\n`);
      await expect(loadConfig(config)).rejects.toThrow(/repos\[0\]\.linked\[0\] must not reference itself/);
      await writeFile(
        config,
        `[[repos]]\npath = "${owner}"\nlinked = ["${target}", "${homePath(target)}"]\n\n[[repos]]\npath = "${target}"\n`,
      );
      await expect(loadConfig(config)).rejects.toThrow(/repos\[0\]\.linked\[1\] duplicates linked\[0\]/);
    } finally {
      await rm(owner, { recursive: true, force: true });
      await rm(target, { recursive: true, force: true });
    }
  });

  test("requires known static format except annotations", () => {
    expect(() =>
      ConfigSchema.parse({ repos: [{ path: ".", static: [{ name: "b", runner: "host", cmd: "b" }] }] }),
    ).toThrow();
    expect(
      ConfigSchema.parse({
        repos: [{ path: ".", static: [{ name: "b", runner: "host", cmd: "b", format: "biome-json" }] }],
      }).repos[0]?.static[0]?.format,
    ).toBe("biome-json");
    expect(
      ConfigSchema.parse({
        repos: [{ path: ".", static: [{ name: "b", runner: "ci", source: "annotations", check: "b" }] }],
      }).repos[0]?.static[0]?.source,
    ).toBe("annotations");
  });

  test("rejects legacy engine settings with one actionable migration message", () => {
    for (const engine of [
      { runner: "opencode" },
      { config_dir: "/old/engine" },
      { mcp: {} },
      { default_backend: "opencode" },
      { routes: { "*": "opencode" } },
      { default_backend: "codex-sub" },
      { routes: { "*": "claude-sub" } },
    ]) {
      const parsed = ConfigSchema.safeParse({ engine });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toHaveLength(1);
        expect(parsed.error.issues[0]?.message).toContain("engine.direct.endpoints");
      }
    }
  });

  test("loadConfig maps legacy severity-routing keys", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-config-"));
    try {
      const path = join(dir, "config.toml");
      await Bun.write(path, '[review]\nmin_severity = "high"\nmax_comments = 12\n');
      const cfg = await loadConfig(path);
      expect(cfg.review.inline_min_severity).toBe("high");
      expect(cfg.review.nitpicks).toBe(true);
      expect(cfg.review.max_inline).toBe(12);
      expect(cfg.legacy_review_keys).toEqual(["min_severity", "max_comments"]);
      expect(cfg.review.reviewer_effort).toEqual({
        correctness: "medium",
        guidelines: "low",
        security: "medium",
        maintainability: "medium",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("root revu settings override TOML while preserving false and empty values", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-runtime-"));
    try {
      await writeFile(
        join(dir, ".revu.yaml"),
        "revu:\n  profile: deep\n  nitpicks: false\n  ignore: []\n  learnings: repo\n  fix_agent: true\n  fix_branch_prefix: revu/repair\n  fix_verify: bun run test\n  documentation:\n    enabled: true\n  security_paths: [untrusted/**]\n",
      );
      await writeFile(join(dir, ".coderabbit.yaml"), "revu:\n  nitpicks: true\n");
      const runtime = await repoRuntimeOverrides(dir);
      const defaults = applyRepoRuntimeOverrides(undefined, dir, runtime.overrides);
      expect(defaults).toMatchObject({
        fix_agent: false,
        fix_branch_prefix: "revu/fix",
        fix_verify: "",
      });
      const effective = applyRepoRuntimeOverrides(
        ConfigSchema.parse({
          repos: [
            {
              path: dir,
              profile: "standard",
              nitpicks: true,
              ignore: ["dist/**"],
              security_paths: ["trusted/**"],
              fix_agent: true,
              fix_branch_prefix: "owner/fix",
              fix_verify: "bun run owner-check",
            },
          ],
        }).repos[0],
        dir,
        runtime.overrides,
      );
      expect(runtime.diagnostics).toEqual([".revu.yaml: ignored .coderabbit.yaml"]);
      expect(effective).toMatchObject({
        profile: "deep",
        nitpicks: false,
        ignore: [],
        learnings: "repo",
        fix_agent: true,
        fix_branch_prefix: "owner/fix",
        fix_verify: "bun run owner-check",
        security_paths: ["trusted/**"],
      });
      expect(runtime.overrides).not.toHaveProperty("documentation");
      expect(runtime.overrides).not.toHaveProperty("agents");
      expect(runtime.overrides).not.toHaveProperty("fix_agent");
      expect(runtime.overrides).not.toHaveProperty("fix_branch_prefix");
      expect(runtime.overrides).not.toHaveProperty("fix_verify");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("resolves root scan settings over configured repository values", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-runtime-"));
    try {
      await writeFile(
        join(dir, ".revu.yaml"),
        "revu:\n  scan: true\n  scan_interval_minutes: 60\n  scan_issues: true\n  scan_fallback_owner: ' octocat ' \n  scan_close_resolved: false\n",
      );
      const config = ConfigSchema.parse({
        repos: [
          {
            path: dir,
            scan: false,
            scan_interval_minutes: 1440,
            scan_issues: false,
            scan_close_resolved: true,
          },
        ],
      });
      await expect(resolveRepoRuntimeConfig(config, config.repos[0], dir)).resolves.toMatchObject({
        repo: {
          scan: true,
          scan_interval_minutes: 60,
          scan_issues: true,
          scan_fallback_owner: "octocat",
          scan_close_resolved: false,
        },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("repository agents exceed prior implicit limits and reject malformed entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-runtime-"));
    try {
      const agents = Array.from(
        { length: 6 },
        (_, index) => `  - name: agent-${index}\n    instructions: inspect ${index}\n    include: [src/**]`,
      ).join("\n");
      await writeFile(join(dir, ".revu.yaml"), `revu:\n  agents:\n${agents}\n`);
      const overrides = await repoRuntimeOverrides(dir);
      expect(overrides.overrides.agents).toHaveLength(6);
      expect(applyRepoRuntimeOverrides(undefined, dir, overrides.overrides)?.agents).toHaveLength(6);
      expect(
        applyRepoRuntimeOverrides(
          { ...RepoSchema.parse({ path: dir }), agents: [{ name: "Kept", instructions: "keep" }] },
          dir,
          { profile: "deep" },
        )?.agents,
      ).toEqual([{ name: "Kept", instructions: "keep" }]);
      await writeFile(
        join(dir, ".revu.yaml"),
        "revu:\n  agents:\n    - name: bad\n      instructions: both\n      file: rules.md\n",
      );
      expect((await repoRuntimeOverrides(dir)).diagnostics).toHaveLength(1);
      await writeFile(
        join(dir, ".revu.yaml"),
        "revu:\n  agents:\n    - name: bad\n      file: ../rules.md\n",
      );
      expect((await repoRuntimeOverrides(dir)).diagnostics).toHaveLength(1);
      await writeFile(
        join(dir, ".revu.yaml"),
        "revu:\n  agents:\n    - name: bad\n      instructions: x\n      include: []\n",
      );
      expect((await repoRuntimeOverrides(dir)).overrides.agents?.[0]?.include).toEqual([]);
      await writeFile(
        join(dir, ".revu.yaml"),
        'revu:\n  agents:\n    - name: bad\n      instructions: x\n      include: [""]\n',
      );
      expect((await repoRuntimeOverrides(dir)).diagnostics).toHaveLength(1);
      await writeFile(
        join(dir, ".revu.yaml"),
        "revu:\n  agents:\n    - name: Duplicate\n      instructions: x\n    - name: duplicate\n      file: rules.md\n",
      );
      expect((await repoRuntimeOverrides(dir)).diagnostics).toHaveLength(1);
      await writeFile(
        join(dir, ".revu.yaml"),
        'revu:\n  agents:\n    - name: bad\n      instructions: x\n      include: ["["]\n',
      );
      expect((await repoRuntimeOverrides(dir)).diagnostics).toHaveLength(1);
      await writeFile(
        join(dir, ".revu.yaml"),
        `revu:\n  agents:\n    - name: ${"a".repeat(65)}\n      instructions: x\n`,
      );
      expect((await repoRuntimeOverrides(dir)).diagnostics).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("nested and CodeRabbit revu settings do not override root runtime settings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-runtime-"));
    try {
      await mkdir(join(dir, "nested"));
      await writeFile(join(dir, ".coderabbit.yml"), "revu:\n  nitpicks: true\n");
      await writeFile(join(dir, "nested/.revu.yaml"), "revu:\n  nitpicks: true\n");
      expect(await repoRuntimeOverrides(dir)).toEqual({ overrides: {}, diagnostics: [] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runtime profiles accept built-ins and configured names and reject unknown names", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-runtime-"));
    try {
      const config = ConfigSchema.parse({ profiles: { careful: {} } });
      await writeFile(join(dir, ".revu.yaml"), "revu:\n  profile: careful\n");
      expect((await resolveRepoRuntimeConfig(config, undefined, dir)).repo?.profile).toBe("careful");
      await writeFile(join(dir, ".revu.yaml"), "revu:\n  profile: deep\n");
      expect((await resolveRepoRuntimeConfig(config, undefined, dir)).repo?.profile).toBe("deep");
      await writeFile(join(dir, ".revu.yaml"), "revu:\n  profile: quick\n");
      expect((await resolveRepoRuntimeConfig(config, undefined, dir)).repo?.profile).toBe("quick");
      await writeFile(join(dir, ".revu.yaml"), "revu:\n  profile: triage\n");
      expect((await resolveRepoRuntimeConfig(config, undefined, dir)).repo?.profile).toBe("triage");
      await writeFile(join(dir, ".revu.yaml"), "revu:\n  profile: missing\n");
      await expect(resolveRepoRuntimeConfig(config, undefined, dir)).rejects.toThrow(
        `unknown profile \"missing\" in ${dir}/.revu.yaml`,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("defaults and strictly validates local decision configuration", () => {
    const onnx = {
      model_dir: "~/.cache/revu/laya-onnx/typed-decisions",
      load_timeout_ms: 60_000,
      threads: 4,
      worker: "auto",
    } as const;
    const decisions = ConfigSchema.parse({}).decisions;
    expect(decisions).toEqual({
      backend: "off",
      url: "http://127.0.0.1:7791",
      timeout_ms: 1500,
      onnx,
      gate: { mode: "off", threshold: 0.9 },
      second_sample: { mode: "off", threshold: 0.3 },
      verify_prefilter: { mode: "off", drop_below: 0.03 },
      reply: { mode: "off", threshold: 0.9 },
    });
    for (const url of [
      "http://localhost:7791",
      "http://127.1:7791",
      "http://2130706433:7791",
      "http://0x7f000001:7791",
      "https://127.0.0.1:7791",
      "http://10.0.0.1:7791",
      "http://[::2]:7791",
    ])
      expect(() => ConfigSchema.parse({ decisions: { backend: "laya-http", url } })).toThrow();
    const defaultHttp = ConfigSchema.parse({ decisions: { backend: "laya-http" } }).decisions;
    expect(defaultHttp.url).toBe("http://127.0.0.1:7791");
    const ipv4Http = ConfigSchema.parse({
      decisions: { backend: "laya-http", url: "http://127.42.0.1:7791" },
    }).decisions;
    expect(ipv4Http.url).toBe("http://127.42.0.1:7791");
    const ipv6Http = ConfigSchema.parse({
      decisions: { backend: "laya-http", url: "http://[::1]:7791" },
    }).decisions;
    expect(ipv6Http.url).toBe("http://[::1]:7791");
    for (const backend of ["off", "laya-onnx"] as const)
      expect(ConfigSchema.parse({ decisions: { backend, url: "https://example.com" } }).decisions.url).toBe(
        "http://127.0.0.1:7791",
      );
    expect(ConfigSchema.parse({ decisions: { backend: "laya-onnx" } }).decisions.onnx).toEqual(onnx);
    for (const worker of ["auto", "off"] as const)
      expect(ConfigSchema.parse({ decisions: { onnx: { worker } } }).decisions.onnx.worker).toBe(worker);
    expect(() => ConfigSchema.parse({ decisions: { onnx: { worker: "on" } } })).toThrow();
    expect(() => ConfigSchema.parse({ decisions: { timeout_ms: 0 } })).toThrow();
    expect(() => ConfigSchema.parse({ decisions: { onnx: { model_dir: "" } } })).toThrow();
    expect(() => ConfigSchema.parse({ decisions: { onnx: { load_timeout_ms: 0 } } })).toThrow();
    expect(() => ConfigSchema.parse({ decisions: { onnx: { load_timeout_ms: 120_001 } } })).toThrow();
    expect(() => ConfigSchema.parse({ decisions: { onnx: { threads: 0 } } })).toThrow();
    expect(() => ConfigSchema.parse({ decisions: { onnx: { threads: 257 } } })).toThrow();
    expect(() => ConfigSchema.parse({ decisions: { onnx: { typo: true } } })).toThrow();
    expect(() => ConfigSchema.parse({ decisions: { gate: { threshold: 1.1 } } })).toThrow();
    expect(() => ConfigSchema.parse({ decisions: { gate: { typo: true } } })).toThrow();
  });
});

test("missing fixer and classifier mappings fail at runtime check, not config parse", async () => {
  const config = ConfigSchema.parse({
    engine: {
      direct: {
        endpoints: { local: { transport: "openai-compatible", base_url: "http://127.0.0.1:4444" } },
        models: { "openai/**": "local" },
      },
    },
    models: { fixer: "private/fixer", classifier: "private/classifier" },
    repos: [{ path: "/repo", fix_agent: true }],
  });
  const check = await createRunner(config).check();
  expect(check.ok).toBe(false);
  expect(check.detail).toContain("endpoint mapping");
  expect(check.detail).toContain("config.example.toml");
});

test("Direct setup examples parse with consistent OpenAI model ids and glob", async () => {
  const modelMap = {
    "openai/gpt-5.5": "gpt-5.5",
    "openai/gpt-5.4-mini": "gpt-5.4-mini",
    "openai/gpt-5.6-luna": "gpt-5.6-luna",
  };
  for (const path of ["../config.example.toml", "../README.md"]) {
    const text = await readFile(new URL(path, import.meta.url), "utf8");
    const toml = path.endsWith(".toml") ? text : text.match(/```toml\n([\s\S]*?)\n```/)?.[1];
    expect(toml).toBeDefined();
    const config = ConfigSchema.parse({ engine: parse(toml as string).engine });
    expect(config.engine.direct?.endpoints.api?.model_map).toEqual(modelMap);
    expect(config.engine.direct?.models).toEqual({ "openai/**": "api" });
  }
  const promptsReadme = await readFile(new URL("../prompts/README.md", import.meta.url), "utf8");
  expect(promptsReadme).toContain("agents/*/prompt.md");
  expect(promptsReadme).not.toContain("engine/opencode");
});

test.each([false, true])(
  "requires an explicit fixer mapping only when a repo enables fixing: %s",
  async (enabled) => {
    const config = ConfigSchema.parse({
      engine: {
        direct: {
          endpoints: { local: { transport: "openai-compatible", base_url: "http://127.0.0.1:4444" } },
          models: { "openai/**": "local" },
        },
      },
      models: { fixer: "private/fixer" },
      repos: [
        { path: "/disabled", fix_agent: false },
        { path: "/selected", fix_agent: enabled },
      ],
    });
    const options = defaultDirectRunnerOptions(config, normalizeToolPolicy({ ignore: [] }));
    expect(options.requiredModels?.includes("private/fixer")).toBe(enabled);
    for (const [role, model] of Object.entries(config.models))
      if (role !== "fixer" && typeof model === "string") expect(options.requiredModels).toContain(model);
    expect(options.requiredModels?.length).toBe(new Set(options.requiredModels).size);
    const check = await createRunner(config).check();
    expect(check.ok).toBe(!enabled);
    if (enabled) expect(check.detail).toContain("endpoint mapping");
  },
);

test("enabled fixer without an explicit model requires the deduplicated correctness fallback", async () => {
  const config = ConfigSchema.parse({
    engine: {
      direct: {
        endpoints: { local: { transport: "openai-compatible", base_url: "http://127.0.0.1:4444" } },
        models: { "openai/**": "local" },
      },
    },
    models: { correctness: "openai/fallback" },
    repos: [{ path: "/enabled", fix_agent: true }],
  });
  expect(config.models.fixer).toBeUndefined();
  const options = defaultDirectRunnerOptions(config, normalizeToolPolicy({ ignore: [] }));
  expect(options.requiredModels?.filter((model) => model === "openai/fallback")).toEqual(["openai/fallback"]);
  expect(options.requiredModels).not.toContain(undefined);
  expect((await createRunner(config).check()).ok).toBe(true);
});
