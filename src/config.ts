// DESIGN §9/§14c. Global config at ~/.config/revu/config.toml.

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import picomatch from "picomatch";
import YAML from "yaml";
import { z } from "zod";
import { safeGitBranch } from "./fix/identity.ts";
import { canonicalPath, isRepoRelativePath } from "./path.ts";
import { resolveRepoConfig } from "./rules/config.ts";
import { isLoopbackDecisionUrl } from "./runner/decision.ts";
import { isDirectBaseUrl } from "./runner/transport.ts";

const severity = z.enum(["critical", "high", "medium", "low"]);
const reviewer = z.enum(["correctness", "guidelines", "security", "maintainability"]);
const verifierEffort = z.enum(["low", "medium"]);
const reviewerEffort = z.enum(["low", "medium", "high"]);
const reviewTests = z.enum(["full", "cheap", "skip"]);
export type ReviewTestsPolicy = z.infer<typeof reviewTests>;
export type ReviewerEffort = z.infer<typeof reviewerEffort>;
const contextProvider = z.enum(["gitnexus", "git"]);
const memoryProvider = z.enum(["hindsight", "file"]);
const profileName = z.string().regex(/^[A-Za-z0-9_-]+$/, "invalid profile name");
const builtInProfiles = ["standard", "deep", "quick", "triage", "scan"] as const;
const positiveBounded = (max: number) => z.number().int().positive().max(max);
const staticFormats = ["sarif", "eslint-json", "rubocop-json", "biome-json"] as const;

const login = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/, "invalid GitHub login");
const githubRepoKey = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "invalid GitHub repo key");
const fixBranchPrefix = z.string().refine((value) => safeGitBranch(value, 79), "invalid fix branch prefix");

const npmPackageName = z
  .string()
  .max(214)
  .regex(
    /^(?:[a-z0-9][a-z0-9._-]*|@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*)$/,
    "invalid npm package name",
  );

const safeSecurityPath = (value: string) =>
  !!value &&
  !value.startsWith("!") &&
  !value.startsWith("/") &&
  !value.startsWith("\\") &&
  !/^[A-Za-z]:[\\/]/.test(value) &&
  !value.split(/[\\/]+/).includes("..");
const defaultReviewIgnore = [
  "**/*.lock",
  "**/bun.lockb",
  "**/package-lock.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "**/Gemfile.lock",
  "**/*.min.*",
  "**/*.map",
  "**/__snapshots__/**",
  "**/*.snap",
  "**/*.generated.*",
  "**/generated/**",
  "**/*.{png,jpg,jpeg,gif,webp,svg,ico,pdf,woff,woff2}",
];

const builtInPrices = {
  "deepseek/deepseek-flash": { input: 0.3, cached_input: 0.006, output: 1.2, cache_write: 0 },
};
const GithubSchema = z
  .object({
    auth: z.enum(["gh", "app"]).default("gh"),
    app_id: z.number().int().positive().optional(),
    private_key_path: z.string().default("~/.config/revu/app.pem"),
    installations: z.record(githubRepoKey, z.number().int().positive()).prefault({}),
    approve: z.enum(["shadow", "live"]).optional(),
  })
  .strict()
  .superRefine((github, ctx) => {
    if (github.auth === "app" && github.app_id == null)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "github.app_id is required when github.auth is app",
        path: ["app_id"],
      });
  });
const sampleMap = z
  .object({
    correctness: positiveBounded(5).optional(),
    guidelines: positiveBounded(5).optional(),
    security: positiveBounded(5).optional(),
    maintainability: positiveBounded(5).optional(),
  })
  .strict();
const samples = z.union([positiveBounded(5), sampleMap]);
const reviewerEfforts = z
  .object({
    correctness: reviewerEffort.optional(),
    guidelines: reviewerEffort.optional(),
    security: reviewerEffort.optional(),
    maintainability: reviewerEffort.optional(),
  })
  .strict()
  .prefault({})
  .transform((efforts) => ({
    correctness: efforts.correctness ?? "medium",
    guidelines: efforts.guidelines ?? "low",
    security: efforts.security ?? "medium",
    maintainability: efforts.maintainability ?? "medium",
  }));
const reviewOverrideKey = z.enum([
  "samples",
  "chunk_max_files",
  "chunk_max_lines",
  "max_tool_reads",
  "reviewers",
]);
export type ReviewOverrideKey =
  | "samples"
  | "chunk_max_files"
  | "chunk_max_lines"
  | "max_tool_reads"
  | "reviewers";
export const ProfileSchema = z.object({
  reviewers: z.array(reviewer).min(1).default(["correctness", "guidelines"]),
  samples: samples.default(1),
  chunk_max_files: positiveBounded(100).default(12),
  chunk_max_lines: positiveBounded(20_000).default(800),
  max_tool_reads: z.number().int().nonnegative().max(500).default(25),
  verifier_effort: verifierEffort.default("low"),
  correctness_model: z.enum(["correctness", "correctness_tests"]).default("correctness"),
  verify: z.boolean().default(true),
});

export const StaticToolSchema = z
  .object({
    name: z.string(),
    runner: z.enum(["ci", "host", "mise", "docker"]),
    cmd: z.string().optional(),
    image: z.string().optional(),
    source: z.enum(["artifact", "annotations"]).optional(),
    artifact: z.string().optional(),
    format: z.enum(staticFormats).optional(),
    check: z.string().optional(),
  })
  .superRefine((tool, ctx) => {
    if (tool.source !== "annotations" && !tool.format)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "static tool format is required",
        path: ["format"],
      });
  });

export interface CustomAgent {
  name: string;
  instructions?: string | undefined;
  file?: string | undefined;
  include?: string[] | undefined;
  exclude?: string[] | undefined;
}

export const CUSTOM_AGENT_GLOB_OPTIONS = { dot: true, strictBrackets: true } as const;
const customAgentGlob = z
  .string()
  .min(1, "agent glob is required")
  .refine((glob) => {
    try {
      picomatch(glob, CUSTOM_AGENT_GLOB_OPTIONS);
      return true;
    } catch {
      return false;
    }
  }, "invalid agent glob");
const CustomAgentSchema: z.ZodType<CustomAgent> = z
  .object({
    name: z
      .string()
      .trim()
      .max(64, "agent name is too long")
      .regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/, "invalid agent name"),
    instructions: z.string().min(1, "agent instructions are required").optional(),
    file: z
      .string()
      .min(1, "agent file is required")
      .refine(isRepoRelativePath, "unsafe agent file")
      .optional(),
    include: z.array(customAgentGlob).optional(),
    exclude: z.array(customAgentGlob).optional(),
  })
  .strict()
  .superRefine((agent, ctx) => {
    if ((agent.instructions !== undefined) === (agent.file !== undefined))
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "agent requires exactly one of instructions or file",
      });
  });
const CustomAgentsSchema = z.array(CustomAgentSchema).superRefine((agents, ctx) => {
  const names = new Set<string>();
  agents.forEach((agent, index) => {
    const name = agent.name.toLowerCase();
    if (names.has(name))
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "agent names must be unique",
        path: [index, "name"],
      });
    names.add(name);
  });
});

export const RepoSchema = z.object({
  path: z.string(),
  linked: z
    .array(z.string().min(1, "linked repository identifier is required"))
    .default([])
    .refine((linked) => new Set(linked).size === linked.length, "linked repositories must be unique"),
  poll: z.boolean().default(false),
  scan: z.boolean().default(false),
  scan_interval_minutes: positiveBounded(43_200).default(1440),
  scan_issues: z.boolean().default(false),
  scan_fallback_owner: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/, "invalid GitHub login")
    .optional(),
  scan_close_resolved: z.boolean().default(true),
  post: z.boolean().default(false),
  /** "user" = ~/.config/revu/learnings/<repo>.yaml, "repo" = <repo>/.revu/learnings.yaml */
  learnings: z.enum(["user", "repo"]).default("user"),
  static: z.array(StaticToolSchema).default([]),
  teachers: z.array(login).default([]),
  authors: z.array(login).default([]),
  profile: profileName.optional(),
  ignore: z.array(z.string()).default([]),
  full_hunks: z.array(z.string()).default([]),
  security_paths: z.array(z.string().max(200).refine(safeSecurityPath, "unsafe security path")).default([]),
  nitpicks: z.boolean().optional(),
  fix_agent: z.boolean().default(false),
  fix_branch_prefix: fixBranchPrefix.default("revu/fix"),
  fix_verify: z.string().max(10_000).default(""),
});

const legacyReviewKey = z.enum(["min_severity", "max_comments"]);
export type LegacyReviewKey = z.infer<typeof legacyReviewKey>;
const ReviewSchema = z.object({
  min_severity: severity.default("medium"),
  max_comments: positiveBounded(100).default(10),
  inline_min_severity: severity.default("medium"),
  security_mode: z.enum(["separate", "lens"]).default("separate"),
  nitpicks: z.boolean().default(true),
  max_inline: positiveBounded(1000).default(100),
  reviewers: z.array(reviewer).min(1).default(["correctness", "guidelines"]),
  max_tool_reads: z.number().int().nonnegative().max(500).default(25),
  caller_evidence: z.boolean().default(false),
  evidence_read_budget: positiveBounded(500).default(10),
  doc_inline_tokens: positiveBounded(200_000).default(4000),
  agents_md_rules: z.boolean().default(true),
  review_tests: reviewTests.default("cheap"),
  second_sample: z.enum(["all", "risk"]).default("all"),
  gate: z.enum(["off", "shadow", "on"]).default("off"),
  delta_classes: z.boolean().default(false),
  ignore: z.array(z.string()).default(defaultReviewIgnore),
  profile: profileName.default("standard"),
  escalate_on_risk: z.boolean().default(true),
  max_parallel: positiveBounded(15).default(3),
  escalate_max_files: positiveBounded(10_000).default(20),
  escalate_fan_in: positiveBounded(10_000).default(5),
  escalate_max_diff_lines: positiveBounded(200_000).default(1500),
  max_planned_runs: positiveBounded(10_000).default(40),
  max_cost_usd: z.number().nonnegative().optional(),
  reviewer_effort: reviewerEfforts,
  walkthrough: z.boolean().default(false),
  task_timeout_ms: z
    .object({
      correctness: positiveBounded(1_800_000).optional(),
      guidelines: positiveBounded(1_800_000).optional(),
      security: positiveBounded(1_800_000).optional(),
      maintainability: positiveBounded(1_800_000).optional(),
    })
    .strict()
    .optional(),
  max_turns: z
    .object({
      correctness: positiveBounded(500).optional(),
      guidelines: positiveBounded(500).optional(),
      security: positiveBounded(500).optional(),
      maintainability: positiveBounded(500).optional(),
    })
    .strict()
    .optional(),
  samples: samples.optional(),
  chunk_max_files: positiveBounded(100).optional(),
  chunk_max_lines: positiveBounded(20_000).optional(),
});
const decisionUrl = z.string().refine(isLoopbackDecisionUrl, "decision url must be literal HTTP loopback");
const DecisionsSchema = z
  .object({
    backend: z.enum(["off", "laya-http", "laya-onnx"]).default("off"),
    url: z.string().optional(),
    timeout_ms: positiveBounded(120_000).default(1500),
    onnx: z
      .object({
        model_dir: z.string().min(1).default("~/.cache/revu/laya-onnx/typed-decisions"),
        load_timeout_ms: positiveBounded(120_000).default(60_000),
        threads: positiveBounded(256).default(4),
        worker: z.enum(["auto", "off"]).default("auto"),
      })
      .strict()
      .prefault({}),
    gate: z
      .object({
        mode: z.enum(["off", "shadow", "active"]).default("off"),
        threshold: z.number().min(0).max(1).default(0.9),
      })
      .strict()
      .prefault({}),
    second_sample: z
      .object({
        mode: z.enum(["off", "shadow", "active"]).default("off"),
        threshold: z.number().min(0).max(1).default(0.3),
      })
      .strict()
      .prefault({}),
    verify_prefilter: z
      .object({
        mode: z.enum(["off", "shadow", "active"]).default("off"),
        drop_below: z.number().min(0).max(1).default(0.03),
      })
      .strict()
      .prefault({}),
    reply: z
      .object({
        mode: z.enum(["off", "shadow", "active"]).default("off"),
        threshold: z.number().min(0).max(1).default(0.9),
      })
      .strict()
      .prefault({}),
  })
  .strict()
  .superRefine((decisions, ctx) => {
    if (
      decisions.backend === "laya-http" &&
      !decisionUrl.safeParse(decisions.url ?? "http://127.0.0.1:7791").success
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "url must be literal HTTP loopback",
        path: ["url"],
      });
  })
  .transform((decisions) => ({
    ...decisions,
    url:
      decisions.backend === "laya-http"
        ? (decisions.url ?? "http://127.0.0.1:7791")
        : "http://127.0.0.1:7791",
  }))
  .prefault({});

export const DIRECT_MIGRATION =
  "OpenCode runner configuration is no longer supported. Remove engine.runner, engine.config_dir, and engine.mcp; use Direct only and configure engine.direct.endpoints plus engine.direct.models (see config.example.toml).";
const EngineSchema = z
  .unknown()
  .superRefine((raw, ctx) => {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const engine = raw as Record<string, unknown>;
      const routes = engine.routes;
      if (
        ["runner", "config_dir", "mcp"].some((key) => Object.hasOwn(engine, key)) ||
        (engine.default_backend !== undefined && engine.default_backend !== "direct") ||
        (routes && typeof routes === "object" && Object.values(routes).some((value) => value !== "direct"))
      ) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: DIRECT_MIGRATION });
      }
    }
  })
  .pipe(
    z
      .object({
        default_backend: z.literal("direct").default("direct"),
        routes: z.record(z.string().min(1), z.literal("direct")).prefault({}),
        direct: z.lazy(() => DirectSchema).optional(),
        task_timeout_ms: positiveBounded(1_800_000).default(300_000),
        max_turns: positiveBounded(500).optional(),
      })
      .strict(),
  )
  .prefault({});
const directEndpointName = z
  .string()
  .max(255)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, "invalid direct endpoint name");
const directApiKeyEnv = z.string().regex(/^[A-Z_][A-Z0-9_]*$/, "invalid direct API key environment variable");
const directBaseUrl = z
  .string()
  .refine(
    isDirectBaseUrl,
    "direct base_url must be HTTPS or loopback HTTP without userinfo, query, or fragment",
  );
export const DirectEndpointSchema = z
  .discriminatedUnion("transport", [
    z
      .object({
        transport: z.literal("openai-compatible"),
        billing: z.enum(["metered", "subscription"]).default("metered"),
        base_url: directBaseUrl,
        api_key_env: directApiKeyEnv.optional(),
        model_map: z.record(z.string().min(1), z.string().min(1)).optional(),
        provider_pin: z.record(z.string().min(1), z.array(z.string().min(1)).min(1)).optional(),
        prompt_cache_key: z.boolean().default(false),
        reasoning_effort: z.boolean().default(false),
        provider_routing: z.boolean().default(false),
        request_timeout_ms: positiveBounded(1_800_000).default(120_000),
      })
      .strict(),
    z
      .object({
        transport: z.literal("anthropic"),
        billing: z.enum(["metered", "subscription"]).default("metered"),
        base_url: directBaseUrl,
        api_key_env: directApiKeyEnv.optional(),
        model_map: z.record(z.string().min(1), z.string().min(1)).optional(),
        request_timeout_ms: positiveBounded(1_800_000).default(120_000),
        max_tokens: positiveBounded(32_000),
        thinking: z.boolean().default(false),
        thinking_budgets: z
          .object({
            low: z.number().int().min(1_024).max(32_000).default(1_024),
            medium: z.number().int().min(1_024).max(32_000).default(4_096),
            high: z.number().int().min(1_024).max(32_000).default(16_384),
          })
          .strict()
          .default({ low: 1_024, medium: 4_096, high: 16_384 }),
      })
      .strict(),
    z
      .object({
        transport: z.literal("openai-codex"),
        // Historical schema default only: production refuses the unlocked G1 namespace.
        // Owners must explicitly configure a separate private auth_file (see §4.1).
        auth_file: z.string().min(1).default("~/.config/revu/auth/openai-codex.json"),
        max_concurrency: positiveBounded(32).default(2),
        request_timeout_ms: positiveBounded(1_800_000).default(300_000),
        reasoning_effort: z.boolean().default(false),
        model_map: z.record(z.string().min(1), z.string().min(1)).optional(),
      })
      .strict(),
  ])
  .superRefine((endpoint, ctx) => {
    if (endpoint.transport === "openai-codex") return;
    let url: URL;
    try {
      url = new URL(endpoint.base_url);
    } catch {
      return;
    }
    if (url.protocol === "https:" && !endpoint.api_key_env)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "api_key_env is required for HTTPS direct endpoints",
        path: ["api_key_env"],
      });
    if (
      endpoint.transport === "anthropic" &&
      endpoint.thinking &&
      Object.values(endpoint.thinking_budgets).some((budget) => budget >= endpoint.max_tokens)
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "thinking budgets must be less than max_tokens when thinking is enabled",
        path: ["thinking_budgets"],
      });
  });
export type DirectEndpoint = z.infer<typeof DirectEndpointSchema>;
const DirectSchema = z
  .object({
    endpoints: z.record(directEndpointName, DirectEndpointSchema).prefault({}),
    models: z.record(z.string().min(1), directEndpointName).prefault({}),
    fallback: z.record(directEndpointName, directEndpointName).prefault({}),
  })
  .strict()
  .superRefine((direct, ctx) => {
    for (const [source, target] of Object.entries(direct.fallback)) {
      if (
        !Object.hasOwn(direct.endpoints, source) ||
        !Object.hasOwn(direct.endpoints, target) ||
        direct.endpoints[source]?.transport !== "openai-codex" ||
        source === target ||
        Object.hasOwn(direct.fallback, target)
      )
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "fallback must reference existing endpoints from openai-codex, with no self-reference, cycles or chains",
          path: ["fallback", source],
        });
    }
    for (const [model, endpoint] of Object.entries(direct.models))
      if (!Object.hasOwn(direct.endpoints, endpoint))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `direct model ${model} references unknown endpoint ${endpoint}`,
          path: ["models", model],
        });
  });

const profileExplicitMarker = Symbol("review_profile_explicit");

const ConfigBaseSchema = z
  .object({
    engine: EngineSchema,
    retention: z
      .object({ enabled: z.boolean().default(true), days: z.number().int().min(1).max(3650).default(30) })
      .strict()
      .prefault({}),
    context: z
      .object({ provider: contextProvider.default("git"), qmd: z.boolean().default(false) })
      .prefault({}),
    memory: z.object({ provider: memoryProvider.default("file") }).prefault({}),
    documentation: z
      .object({
        enabled: z.boolean().default(false),
        packages: z
          .array(
            z
              .string()
              .max(214)
              .regex(/^[a-z0-9][a-z0-9._-]*$/, "invalid unscoped npm package name"),
          )
          .max(20)
          .default([])
          .transform((packages) => [...new Set(packages)]),
      })
      .prefault({}),
    checks: z
      .object({
        secrets: z.boolean().default(true),
        config_syntax: z.boolean().default(true),
        osv_packages: z
          .array(npmPackageName)
          .max(100)
          .default([])
          .transform((packages) => [...new Set(packages)]),
      })
      .strict()
      .prefault({}),
    webhook: z
      .object({
        listen: z.string().min(1).default("127.0.0.1:8787"),
        path: z
          .string()
          .regex(/^\/[^?#\s]*$/, "webhook path must be an absolute URL path")
          .superRefine((path, ctx) => {
            let canonical: string;
            try {
              canonical = new URL(path, "http://localhost").pathname;
            } catch {
              ctx.addIssue({ code: "custom", message: "webhook.path must be a valid URL path" });
              return;
            }
            if (canonical !== path)
              ctx.addIssue({
                code: "custom",
                message: `webhook.path must be canonical (did you mean ${canonical}?)`,
              });
          })
          .default("/github/webhooks"),
        secret_file: z.string().min(1).default("~/.config/revu/webhook-secret"),
        max_body_bytes: positiveBounded(1_073_741_824).default(1_048_576),
        max_queue: positiveBounded(1_000_000).default(100),
        max_queue_per_pr: positiveBounded(1_000_000).default(10),
        max_command_age_hours: z.number().positive().finite().default(24),
      })
      .strict()
      .prefault({}),
    github: GithubSchema.prefault({}),
    output: z
      .object({
        footer: z.boolean().default(true),
        footer_url: z.string().default(""),
        footer_label: z.string().default(""),
      })
      .prefault({}),
    tui: z
      .object({
        theme: z.string().default("default"),
        variant: z.enum(["auto", "dark", "light"]).default("auto"),
        syntax_downloads: z.boolean().default(true),
      })
      .prefault({}),
    models: z
      .object({
        correctness: z.string().default("openai/gpt-5.5"),
        correctness_tests: z.string().default("openai/gpt-5.6-luna"),
        guidelines: z.string().default("openai/gpt-5.4-mini"),
        security: z.string().default("openai/gpt-5.5"),
        maintainability: z.string().optional(),
        verifier: z.string().default("openai/gpt-5.5"),
        classifier: z.string().default("openai/gpt-5.4-mini"),
        gate: z.string().optional(),
        ask: z.string().optional(),
        fixer: z.string().optional(),
      })
      .prefault({}),
    prices: z
      .record(
        z.string(),
        z
          .object({
            input: z.number().nonnegative(),
            cached_input: z.number().nonnegative().optional(),
            output: z.number().nonnegative(),
            cache_write: z.number().nonnegative().optional(),
          })
          .strict()
          .refine((price) => price.cached_input === undefined || price.cached_input <= price.input, {
            message: "cached_input must not exceed input",
            path: ["cached_input"],
          }),
      )
      .prefault({})
      .transform((prices) => ({ ...builtInPrices, ...prices })),
    profiles: z.record(profileName, ProfileSchema).prefault({}),
    review: ReviewSchema.prefault({}),
    decisions: DecisionsSchema,
    fix: z
      .object({
        max_files: positiveBounded(100).default(20),
        max_diff_bytes: positiveBounded(1_048_576).default(65_536),
        timeout_ms: positiveBounded(1_800_000).default(900_000),
        verify_timeout_ms: positiveBounded(1_800_000).default(600_000),
        max_cost_usd: z.number().positive().max(1_000).default(2),
      })
      .prefault({}),
    poll: z.object({ max_daily_cost_usd: z.number().nonnegative().optional() }).prefault({}),
    hindsight: z
      .object({
        url: z.string().default("http://localhost:8888"),
        bank_template: z.string().default("review::{repo}"),
        recall_dev_bank: z.boolean().default(false),
        enabled: z.boolean().default(true),
        mutation_timeout_ms: positiveBounded(120_000).default(15_000),
      })
      .prefault({}),
    repos: z.array(RepoSchema).default([]),
    review_explicit_overrides: z.array(reviewOverrideKey).default([]),
    profile_explicit_overrides: z.record(profileName, z.array(reviewOverrideKey)).prefault({}),
    legacy_review_keys: z.array(legacyReviewKey).default([]),
    review_profile_explicit: z.boolean().default(false),
  })
  .superRefine((config, ctx) => {
    const names = new Set([...builtInProfiles, ...Object.keys(config.profiles)]);
    if (!names.has(config.review.profile))
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "unknown review profile",
        path: ["review", "profile"],
      });
    config.repos.forEach((repo, i) => {
      if (repo.profile && !names.has(repo.profile))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "unknown repo profile",
          path: ["repos", i, "profile"],
        });
    });
    for (const repo of config.repos) repo.authors = repo.authors.map((author) => author.toLowerCase());
  })
  .transform((config) => {
    Object.defineProperty(config, profileExplicitMarker, { value: config.review_profile_explicit });
    return config;
  });

export const ConfigSchema = z.preprocess((raw) => {
  if (!raw || typeof raw !== "object") return raw;
  const record = raw as Record<string | symbol, unknown>;
  const review = record.review;
  const parsed = record[profileExplicitMarker];
  return {
    ...record,
    review_profile_explicit:
      typeof parsed === "boolean"
        ? parsed
        : !!review && typeof review === "object" && Object.hasOwn(review, "profile"),
  };
}, ConfigBaseSchema);

export type Config = z.infer<typeof ConfigSchema>;
export type RepoConfig = z.infer<typeof RepoSchema> & { agents?: CustomAgent[] | undefined };
export type ProfileConfig = z.infer<typeof ProfileSchema>;

function validateLinkedRepos(repos: Array<z.infer<typeof RepoSchema>>): void {
  if (!repos.some((repo) => repo.linked.length > 0)) return;
  const paths = new Map<string, number>();
  repos.forEach((repo, index) => {
    const existing = paths.get(repo.path);
    if (existing !== undefined)
      throw new Error(`repos[${index}].path duplicates canonical repos[${existing}].path`);
    paths.set(repo.path, index);
  });
  repos.forEach((repo, repoIndex) => {
    const linked = new Map<string, number>();
    repo.linked.forEach((path, linkedIndex) => {
      if (path === repo.path)
        throw new Error(`repos[${repoIndex}].linked[${linkedIndex}] must not reference itself`);
      const existing = linked.get(path);
      if (existing !== undefined)
        throw new Error(`repos[${repoIndex}].linked[${linkedIndex}] duplicates linked[${existing}]`);
      linked.set(path, linkedIndex);
      if (!paths.has(path))
        throw new Error(`repos[${repoIndex}].linked[${linkedIndex}] must reference a configured repo`);
    });
  });
}

export function effectiveReviewTests(profile: string, policy: ReviewTestsPolicy): ReviewTestsPolicy {
  return profile === "deep" ? "full" : policy;
}

export function defaultConfigDir(env: { [key: string]: string | undefined } = process.env): string {
  const home = env.HOME ?? ".";
  const xdg = env.XDG_CONFIG_HOME ?? (home === "." ? ".config" : `${home}/.config`);
  return `${xdg}/revu`;
}

export function defaultConfigPath(env: { [key: string]: string | undefined } = process.env): string {
  return `${defaultConfigDir(env)}/config.toml`;
}

export async function loadConfig(path = defaultConfigPath()): Promise<Config> {
  const { parse } = await import("smol-toml");
  const file = Bun.file(path);
  if (!(await file.exists())) return ConfigSchema.parse({});
  const raw = parse(await file.text());
  const legacy = legacyReviewKeysUsed(raw);
  const review =
    raw && typeof raw === "object" ? (raw as { review?: Record<string, unknown> }).review : undefined;
  const config = ConfigSchema.parse({
    ...raw,
    review: {
      ...review,
      ...(legacy.includes("min_severity")
        ? { inline_min_severity: review?.min_severity, nitpicks: true }
        : {}),
      ...(legacy.includes("max_comments") ? { max_inline: review?.max_comments } : {}),
    },
  });
  config.review_explicit_overrides = reviewOverrideKeys(raw);
  config.profile_explicit_overrides = profileOverrideKeys(raw);
  config.legacy_review_keys = legacy;
  config.repos = await Promise.all(
    config.repos.map(async (repo) => ({
      ...repo,
      path: await canonicalPath(repo.path),
      linked: await Promise.all(repo.linked.map(canonicalPath)),
    })),
  );
  validateLinkedRepos(config.repos);
  return config;
}

export interface RepoRuntimeOverrides {
  profile?: string | undefined;
  nitpicks?: boolean | undefined;
  ignore?: string[] | undefined;
  agents?: CustomAgent[] | undefined;
  learnings?: "user" | "repo" | undefined;
  scan?: boolean | undefined;
  scan_interval_minutes?: number | undefined;
  scan_issues?: boolean | undefined;
  scan_fallback_owner?: string | undefined;
  scan_close_resolved?: boolean | undefined;
}

export async function repoRuntimeOverrides(root: string): Promise<{
  overrides: RepoRuntimeOverrides;
  diagnostics: string[];
}> {
  const config = await resolveRepoConfig(".revu.yaml", async (path) => {
    try {
      return await readFile(resolve(root, path), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }).catch((error) => ({ error }));
  if (!config) return { overrides: {}, diagnostics: [] };
  if ("error" in config)
    return { overrides: {}, diagnostics: [`Repo config ignored: ${message(config.error)}`] };
  if (config.source !== "yaml") return { overrides: {}, diagnostics: [] };
  const diagnostics = config.ignored.map((path) => `${config.path}: ignored ${path}`);
  try {
    const revu = (YAML.parse(config.text) as { revu?: unknown } | null)?.revu;
    if (!revu || typeof revu !== "object") return { overrides: {}, diagnostics };
    const parsed = z
      .object({
        profile: profileName.optional(),
        nitpicks: z.boolean().optional(),
        ignore: z.array(z.string()).optional(),
        agents: CustomAgentsSchema.optional(),
        learnings: z.enum(["user", "repo"]).optional(),
        scan: z.boolean().optional(),
        scan_interval_minutes: positiveBounded(43_200).optional(),
        scan_issues: z.boolean().optional(),
        scan_fallback_owner: z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/, "invalid GitHub login")
          .optional(),
        scan_close_resolved: z.boolean().optional(),
      })
      .strip()
      .parse(revu);
    return { overrides: parsed, diagnostics };
  } catch (error) {
    return {
      overrides: {},
      diagnostics: [...diagnostics, `${config.path}: revu ignored: ${message(error)}`],
    };
  }
}

export function applyRepoRuntimeOverrides(
  repo: RepoConfig | undefined,
  root: string,
  overrides: RepoRuntimeOverrides,
): RepoConfig | undefined {
  if (!repo && Object.keys(overrides).length === 0) return undefined;
  const resolved = RepoSchema.parse({ path: repo?.path ?? root, ...repo, ...overrides });
  const agents = overrides.agents ?? repo?.agents;
  return agents === undefined ? resolved : { ...resolved, agents };
}

export async function resolveRepoRuntimeConfig(
  config: Config,
  configuredRepo: RepoConfig | undefined,
  root: string,
): Promise<{ repo: RepoConfig | undefined; diagnostics: string[] }> {
  const runtime = await repoRuntimeOverrides(root);
  const profile = runtime.overrides.profile;
  if (profile && !new Set([...builtInProfiles, ...Object.keys(config.profiles)]).has(profile))
    throw new Error(`unknown profile "${profile}" in ${root}/.revu.yaml`);
  return {
    repo: applyRepoRuntimeOverrides(configuredRepo, root, runtime.overrides),
    diagnostics: runtime.diagnostics,
  };
}
export function legacyReviewKeysUsed(raw: unknown): LegacyReviewKey[] {
  const review = raw && typeof raw === "object" ? (raw as { review?: unknown }).review : undefined;
  if (!review || typeof review !== "object") return [];
  return (["min_severity", "max_comments"] as LegacyReviewKey[]).filter((key) => Object.hasOwn(review, key));
}
function reviewOverrideKeys(raw: unknown): ReviewOverrideKey[] {
  const review = raw && typeof raw === "object" ? (raw as { review?: unknown }).review : undefined;
  if (!review || typeof review !== "object") return [];
  return (
    ["samples", "chunk_max_files", "chunk_max_lines", "max_tool_reads", "reviewers"] as ReviewOverrideKey[]
  ).filter((key) => Object.hasOwn(review, key));
}
function profileOverrideKeys(raw: unknown): Record<string, ReviewOverrideKey[]> {
  const profiles = raw && typeof raw === "object" ? (raw as { profiles?: unknown }).profiles : undefined;
  if (!profiles || typeof profiles !== "object") return {};
  return Object.fromEntries(
    Object.entries(profiles as Record<string, unknown>).flatMap(([name, profile]) => {
      if (!profile || typeof profile !== "object") return [];
      const keys = (
        [
          "samples",
          "chunk_max_files",
          "chunk_max_lines",
          "max_tool_reads",
          "reviewers",
        ] as ReviewOverrideKey[]
      ).filter((key) => Object.hasOwn(profile, key));
      return keys.length ? [[name, keys]] : [];
    }),
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
