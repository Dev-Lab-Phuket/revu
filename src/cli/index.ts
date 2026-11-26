#!/usr/bin/env bun
// DESIGN §4. Every command is a stub; implement in the phase order of DESIGN §14.

import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { createInterface } from "node:readline/promises";
import { Command } from "commander";
import packageJson from "../../package.json" with { type: "json" };
import { sanitizedChildEnv } from "../child-env.ts";
import { defaultConfigPath, loadConfig, resolveRepoRuntimeConfig } from "../config.ts";
import { git } from "../input/git.ts";
import { selectReviewInput } from "../input/selection.ts";
import { parseModelOverrides } from "../model-overrides.ts";
import { parseOutputFormat } from "../output/protocol.ts";
import { canonicalPath, canonicalRepoPaths, expandPath, parseGithubOrigin } from "../path.ts";
import { matchRulesWithDiagnostics } from "../rules/coderabbit.ts";
import { resolveRepoConfig } from "../rules/config.ts";
import { CodexOAuthCancelled } from "../runner/codex-isolation.ts";
import { closeDecisionClients } from "../runner/decision-factory.ts";
import { createRunner } from "../runner/routing.ts";
import { StateDb, defaultStatePath } from "../state/db.ts";
import "../types.ts";
import { WebhookSecretError } from "../webhook/verify.ts";
import { runAskCommand } from "./ask.ts";
import { runAuthCommand } from "./auth.ts";
import { runBenchRecordCommand, runBenchScoreCommand } from "./bench.ts";
import {
  parseDecisionQuestion,
  parseDecisionSince,
  runDecisionsExportCommand,
  runDecisionsSetupCommand,
} from "./decisions.ts";
import { runDoctor } from "./doctor.ts";
import { runFeedbackCommand } from "./feedback.ts";
import { runInit, runInitRepo } from "./init.ts";
import { installLaunchd, launchdCommand, removeLaunchd } from "./launchd.ts";
import {
  assessLearningConflicts,
  editLearningCommand,
  learningSummary,
  listLearningsCommand,
  promoteLearningCommand,
  removeLearningCommand,
} from "./learnings.ts";
import { runLocalReview, safeRepoKey } from "./local.ts";
import { legacyReviewDirectories, localReviewRoot } from "./local-repo.ts";
import { emitDiagnostics, runPollLoop, runPollOnce } from "./poll.ts";
import { runPrReview } from "./pr.ts";
import { runPrune } from "./prune.ts";
import { runRulesMigrateCommand } from "./rules-migrate-command.ts";
import { runRunsCommand } from "./runs.ts";
import { runRunsInspectCommand } from "./runs-inspect.ts";
import { runScan } from "./scan.ts";
import { runSkillsCommand } from "./skills.ts";
import { runReviewWithTui, runTuiCommand } from "./tui.ts";
import { emitTuiDiagnostics, resolveTuiTheme } from "./tui-theme.ts";
import { runWebhookServe, runWebhookStatus } from "./webhook.ts";
import { WebhookStartupRefusal, validateWebhookMode } from "./webhook-options.ts";
import { runWebhookRetry } from "./webhook-retry.ts";

const program = new Command()
  .name("revu")
  .description(
    "Local PR reviewer. Honours .revu.yaml, with CodeRabbit read-only fallback, learns from feedback.",
  )
  .version(packageJson.version)
  .option("--config <path>", "config.toml path");

let stopMaintenance: (() => void) | undefined;
program.hook("preAction", async (_program, command) => {
  // Maintenance commands and read-only inspection never trigger background writes.
  // Serve must validate auth/private secret before opening state; defer its upkeep to review/poll.
  if (!["pr", "branch", "staged", "changes", "commit", "poll"].includes(command.name())) return;
  const { startDatabaseMaintenance } = await import("./database-maintenance.ts");
  const path = command.optsWithGlobals().config;
  stopMaintenance = await startDatabaseMaintenance(path ? expandPath(path) : undefined);
});
program.hook("postAction", () => {
  stopMaintenance?.();
  stopMaintenance = undefined;
});

const skills = program.command("skills").description("install or remove bundled CLI-only agent skills");
skills
  .command("install")
  .requiredOption("--to <target>", "claude, opencode, codex, or universal (home-wide)")
  .option("--force", "replace fixed skill files; preserve siblings")
  .action(async (opts) => {
    await runSkillsCommand({ action: "install", to: opts.to, force: opts.force });
  });
skills
  .command("uninstall")
  .requiredOption("--to <target>", "claude, opencode, codex, or universal (home-wide)")
  .action(async (opts) => {
    await runSkillsCommand({ action: "uninstall", to: opts.to });
  });

const auth = program.command("auth").description("owner-local OpenAI Codex authentication");
auth
  .command("status [provider]")
  .description("inspect distinct trusted stores, expiry and masked account; no SDK calls")
  .option("--endpoint <name>", "select a trusted Codex endpoint")
  .action(async (provider, opts, cmd) => {
    process.exitCode = (
      await runAuthCommand("status", provider, {
        endpoint: opts.endpoint,
        configPath: cmd.optsWithGlobals().config ? expandPath(cmd.optsWithGlobals().config) : undefined,
      })
    ).ok
      ? 0
      : 1;
  });
for (const action of ["login", "logout"] as const) {
  auth
    .command(`${action} <provider>`)
    .description(
      action === "login"
        ? "explicit interactive owner OAuth login outside CI"
        : "delete local credentials under the mutation lock",
    )
    .option("--endpoint <name>", "select a trusted Codex endpoint (required for multiple stores)")
    .action(async (provider, opts, cmd) => {
      process.exitCode = (
        await runAuthCommand(action, provider, {
          endpoint: opts.endpoint,
          configPath: cmd.optsWithGlobals().config ? expandPath(cmd.optsWithGlobals().config) : undefined,
        })
      ).ok
        ? 0
        : 1;
    });
}

function selectedConfigDir(cmd: Command): string {
  const configured = cmd.optsWithGlobals().config;
  return dirname(configured ? expandPath(configured) : defaultConfigPath());
}

program
  .command("init")
  .description("create a Direct config template or a repository .revu.yaml")
  .option("--repo", "create a minimal .revu.yaml in cwd")
  .addHelpText(
    "after",
    "\nDocumentation is opt-in. Set documentation.enabled = true and packages, then set CONTEXT7_API_KEY in the environment; never store the key in config.",
  )
  .action(async (opts, cmd) => {
    const configPath = cmd.optsWithGlobals().config ? expandPath(cmd.optsWithGlobals().config) : undefined;
    const input = process.stdin.isTTY
      ? createInterface({ input: process.stdin, output: process.stdout })
      : undefined;
    try {
      const result = opts.repo
        ? await runInitRepo({
            repo: process.cwd(),
            interactive: input !== undefined,
            confirm: async (path) =>
              ((await input?.question(`create ${path}? [y/N] `)) ?? "").trim().toLowerCase() === "y",
            stdout: console.log,
          })
        : await runInit({
            ...(configPath ? { configPath } : {}),
            stdout: console.log,
          });
      process.exitCode = result.ok ? 0 : 1;
    } finally {
      input?.close();
    }
  });

program
  .command("tui")
  .description("open the review dashboard")
  .option("--run <id>", "replay a stored run")
  .option("--attach [run]", "follow newest running run or attach to run id/prefix")
  .option("--attach-timeout <seconds>", "attach wait timeout (1-3600 seconds)")
  .option("--theme <name>", "TUI theme")
  .option("--strict-theme", "reject theme contrast repairs")
  .action(async (opts, cmd) => {
    if (!process.stdout.isTTY) throw new Error("revu tui requires a TTY");
    const configPath = cmd.optsWithGlobals().config
      ? expandPath(cmd.optsWithGlobals().config)
      : defaultConfigPath();
    const config = await loadConfig(configPath);
    const learningOwners: Record<string, string> = {};
    const repoPaths = await dashboardRepoPaths(config, process.cwd(), learningOwners);
    const launch = await resolveTuiTheme({
      config,
      configPath,
      repoDir: await tuiRepoRoot(process.cwd()),
      name: opts.theme,
      strict: opts.strictTheme,
    });
    emitTuiDiagnostics(launch.theme);
    process.exitCode = await runTuiCommand({
      ...tuiAttachOptions(opts),
      onAttachStatus: (status) => console.error(`attach: ${status}`),
      loadLearningCounts: async () => {
        const counts: Record<string, number> = {};
        for (const repo of config.repos) {
          const summary = await learningSummary(repo.path, config).catch(() => undefined);
          if (summary) counts[summary.repoKey] = summary.count;
        }
        return counts;
      },
      repoPaths,
      learningOwners,
      doctorSummary: "doctor: no data",
      loadDoctorSummary: async () => {
        const doctor = await runDoctor({ configPath });
        const issues = doctor.checks.filter((check) => check.status !== "pass").length;
        return issues ? `doctor: ${issues} issues` : "doctor: ok";
      },
      config,
      configDir: selectedConfigDir(cmd),
      theme: launch.theme,
      themePicker: launch.picker,
    });
  });

export function tuiAttachOptions(opts: { attach?: boolean | string; attachTimeout?: string; run?: string }) {
  const attach = opts.attach !== undefined;
  const attachTimeout = opts.attachTimeout === undefined ? 120 : Number(opts.attachTimeout);
  if (!Number.isInteger(attachTimeout) || attachTimeout < 1 || attachTimeout > 3600)
    throw new Error("--attach-timeout must be an integer from 1 to 3600");
  const runId = opts.run ?? (typeof opts.attach === "string" ? opts.attach : undefined);
  return {
    attach,
    attachTimeoutMs: attachTimeout * 1_000,
    ...(runId === undefined ? {} : { runId }),
  };
}

program
  .command("ask <pr> <question>")
  .description("answer one read-only question about a pull request")
  .addHelpText(
    "after",
    "\nGitHub PR conversation comments also accept @revu ask <question> or @revu <multiword question> from trusted humans. Questions are one-shot, read-only, limited to 2,000 Unicode code points, and do not load linked repositories.",
  )
  .option("--repo <path>", "repo path (default: cwd)")
  .option("--model <overrides>", "stage=model overrides")
  .option("--output-format <format>", "text, json, or stream-json")
  .action(async (pr, question, opts, cmd) => {
    const config = await loadConfig(cmd.optsWithGlobals().config);
    process.exitCode = await runAskCommand({
      number: parsePrNumber(pr),
      question,
      ...(opts.repo ? { repo: opts.repo } : {}),
      config,
      ...(opts.model ? { modelOverrides: parseModelOverrides(opts.model) } : {}),
      outputFormat: parseOutputFormat(opts.outputFormat),
      stdout: console.log,
    });
  });

program
  .command("pr <number>")
  .description("review a pull request (dry-run unless --post or repo.post=true)")
  .option("--repo <path>", "repo path (default: cwd)")
  .option("--full", "ignore last_reviewed_sha, review whole diff")
  .option("--dry-run", "print findings, post nothing")
  .option("--debug-artifacts", "capture sensitive private application prompts locally (opt-in)")
  .option("--post", "post review to GitHub")
  .option("--profile <name>", "review profile")
  .option("--force", "allow plans over review.max_planned_runs and bypass trivial skip")
  .option("--fresh", "skip cached chunk results")
  .option("--no-cache", "disable chunk cache reads and writes")
  .option("--quiet", "suppress progress output")
  .option("--json", "alias for --output-format json")
  .option("--output-format <format>", "text, json, or stream-json")
  .option("--fix-prompt", "append fix prompt (dry-run only for PR)")
  .option("--prompt <text>", "one-run author instructions")
  .option("--model <overrides>", "stage=model overrides")
  .option("--tui", "show live TUI when stdout is a TTY")
  .option("--theme <name>", "TUI theme")
  .option("--strict-theme", "reject theme contrast repairs")
  .action(async (number, opts, cmd) => {
    const outputFormat = parseOutputFormat(opts.outputFormat, opts.json);
    const tui = opts.tui === true && process.stdout.isTTY;
    if (opts.tui && !process.stdout.isTTY)
      console.error("warning: --tui ignored because stdout is not a TTY");
    const modelOverrides = opts.model ? parseModelOverrides(opts.model) : undefined;
    if ((opts.fixPrompt || tui) && !opts.dryRun)
      throw new Error(tui ? "pr --tui requires --dry-run" : "pr --fix-prompt requires --dry-run");
    const cfg = await loadConfig(
      cmd.optsWithGlobals().config ? expandPath(cmd.optsWithGlobals().config) : undefined,
    );
    const launch = await prepareTui(tui, opts, cfg, cmd, opts.repo);
    const review = (input: { runId?: string; state?: StateDb; signal?: AbortSignal }) =>
      runPrReview({
        number: parsePrNumber(number),
        repo: opts.repo,
        full: opts.full,
        post: tui ? false : opts.post,
        dryRun: tui ? true : opts.dryRun,
        debugArtifacts: opts.debugArtifacts,
        profile: parseProfileName(opts.profile),
        force: opts.force,
        fresh: opts.fresh,
        noCache: opts.cache === false,
        quiet: opts.quiet,
        outputFormat: tui ? "text" : outputFormat,
        fixPrompt: opts.fixPrompt,
        prompt: opts.prompt,
        modelOverrides,
        config: cfg,
        configDir: selectedConfigDir(cmd),
        ...(tui ? {} : { stdout: console.log, stderr: console.error }),
        ...input,
      });
    const result = tui
      ? await runReviewWithTui({
          repo: opts.repo,
          repoPaths: await tuiRepoPaths(cfg, opts.repo),
          config: cfg,
          configDir: selectedConfigDir(cmd),
          theme: requireTuiLaunch(launch).theme,
          themePicker: requireTuiLaunch(launch).picker,
          review,
        })
      : await review({});
    process.exitCode =
      "status" in result ? (result.status === "aborted" ? 130 : result.value.exitCode) : result.exitCode;
  });

function parsePrNumber(value: string): number {
  if (!/^[1-9]\d*$/.test(value)) throw new Error("PR number must be a positive integer");
  return Number(value);
}
function parseProfileName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("profile name must match [A-Za-z0-9_-]+");
  return value;
}

async function tuiRepoPaths(
  config: Awaited<ReturnType<typeof loadConfig>>,
  repo?: string,
): Promise<Record<string, string>> {
  return canonicalRepoPaths([...config.repos.map((item) => item.path), repo ?? process.cwd()]);
}

export async function dashboardRepoPaths(
  config: Awaited<ReturnType<typeof loadConfig>>,
  cwd = process.cwd(),
  learningOwners: Record<string, string> = {},
): Promise<Record<string, string>> {
  const paths = await canonicalRepoPaths(config.repos.map((item) => item.path));
  try {
    // Only register an identity derived from an actual checkout, never a historical run key.
    const current = await canonicalPath(cwd);
    const root = await localReviewRoot(current);
    const key = await safeRepoKey(root);
    paths[key] ??= root;
    const currentKey = await safeRepoKey(current);
    paths[currentKey] ??= root;
    if (currentKey !== key) learningOwners[currentKey] ??= current;
    if (key.startsWith("local/")) {
      for (const directory of await legacyReviewDirectories(root)) {
        const legacyKey = `local/${createHash("sha1").update(directory).digest("hex").slice(0, 12)}`;
        paths[legacyKey] ??= root;
        if (legacyKey !== key) learningOwners[legacyKey] ??= directory;
      }
    }
  } catch {
    // Dashboard history remains available when cwd is not a Git checkout.
  }
  return paths;
}

function requireTuiLaunch(launch: Awaited<ReturnType<typeof prepareTui>>) {
  if (!launch) throw new Error("TUI launch was not prepared");
  return launch;
}

async function tuiRepoRoot(cwd: string): Promise<string> {
  const resolved = await canonicalPath(cwd);
  try {
    return canonicalPath(await git(resolved, ["rev-parse", "--show-toplevel"]));
  } catch {
    return resolved;
  }
}

async function prepareTui(
  tui: boolean,
  opts: { theme?: string; strictTheme?: boolean },
  config: Awaited<ReturnType<typeof loadConfig>>,
  cmd: Command,
  repo?: string,
) {
  if (!tui) return undefined;
  const configured = cmd.optsWithGlobals().config;
  const configPath = configured ? expandPath(configured) : defaultConfigPath();
  const launch = await resolveTuiTheme({
    config,
    configPath,
    repoDir: await tuiRepoRoot(repo ? expandPath(repo) : process.cwd()),
    ...(opts.theme ? { name: opts.theme } : {}),
    ...(opts.strictTheme ? { strict: true } : {}),
  });
  emitTuiDiagnostics(launch.theme);
  return launch;
}

program
  .command("scan")
  .description("scan committed HEAD locally; persistence is opt-in with --persist")
  .option("--repo <path>", "repo path (default: cwd)")
  .option("--profile <name>", "review profile")
  .option("--persist", "persist scan findings and optionally reconcile configured GitHub issues")
  .option("--force", "allow plans over review.max_planned_runs")
  .option("--fresh", "accepted for local-review consistency")
  .option("--quiet", "suppress progress output")
  .option("--json", "alias for --output-format json")
  .option("--output-format <format>", "text, json, or stream-json")
  .option("--prompt <text>", "one-run author instructions")
  .option("--model <overrides>", "stage=model overrides")
  .action(async (opts, cmd) => {
    const config = await loadConfig(cmd.optsWithGlobals().config);
    const result = await runScan({
      repo: opts.repo,
      profile: parseProfileName(opts.profile),
      persist: opts.persist === true,
      force: opts.force,
      fresh: opts.fresh,
      quiet: opts.quiet,
      outputFormat: parseOutputFormat(opts.outputFormat, opts.json),
      prompt: opts.prompt,
      ...(opts.model ? { modelOverrides: parseModelOverrides(opts.model) } : {}),
      config,
      configDir: selectedConfigDir(cmd),
      stdout: console.log,
      stderr: console.error,
    });
    process.exitCode = result.exitCode;
  });

program
  .command("branch [ref]")
  .description("review current branch against base, local report only")
  .option("--repo <path>")
  .option("--fail-on <severity>", "exit non-zero at or above this severity")
  .option("--profile <name>", "review profile")
  .option("--force", "allow plans over review.max_planned_runs and bypass trivial skip")
  .option("--fresh", "skip cached chunk results")
  .option("--no-cache", "disable chunk cache reads and writes")
  .option("--quiet", "suppress progress output")
  .option("--json", "alias for --output-format json")
  .option("--output-format <format>", "text, json, or stream-json")
  .option("--fix-prompt", "append fix prompt")
  .option("--prompt <text>", "one-run author instructions")
  .option("--model <overrides>", "stage=model overrides")
  .option("--tui", "show live TUI when stdout is a TTY")
  .option("--theme <name>", "TUI theme")
  .option("--strict-theme", "reject theme contrast repairs")
  .action(async (ref, opts, cmd) => {
    const outputFormat = parseOutputFormat(opts.outputFormat, opts.json);
    const tui = opts.tui === true && process.stdout.isTTY;
    if (opts.tui && !process.stdout.isTTY)
      console.error("warning: --tui ignored because stdout is not a TTY");
    const modelOverrides = opts.model ? parseModelOverrides(opts.model) : undefined;
    const cfg = await loadConfig(cmd.optsWithGlobals().config);
    const launch = await prepareTui(tui, opts, cfg, cmd, opts.repo);
    const review = (input: { runId?: string; state?: StateDb; signal?: AbortSignal }) =>
      runLocalReview({
        mode: "branch",
        ref,
        repo: opts.repo,
        failOn: opts.failOn,
        profile: parseProfileName(opts.profile),
        force: opts.force,
        fresh: opts.fresh,
        noCache: opts.cache === false,
        quiet: opts.quiet,
        outputFormat: tui ? "text" : outputFormat,
        fixPrompt: opts.fixPrompt,
        prompt: opts.prompt,
        modelOverrides,
        config: cfg,
        configDir: selectedConfigDir(cmd),
        ...(tui ? {} : { stdout: console.log, stderr: console.error }),
        ...input,
      });
    const result = tui
      ? await runReviewWithTui({
          repo: opts.repo,
          repoPaths: await tuiRepoPaths(cfg, opts.repo),
          config: cfg,
          configDir: selectedConfigDir(cmd),
          theme: requireTuiLaunch(launch).theme,
          themePicker: requireTuiLaunch(launch).picker,
          review,
        })
      : await review({});
    process.exitCode =
      "status" in result ? (result.status === "aborted" ? 130 : result.value.exitCode) : result.exitCode;
  });

program
  .command("staged")
  .description("review staged changes, local report only")
  .option("--repo <path>")
  .option("--fail-on <severity>")
  .option("--profile <name>", "review profile")
  .option("--force", "allow plans over review.max_planned_runs and bypass trivial skip")
  .option("--fresh", "skip cached chunk results")
  .option("--no-cache", "disable chunk cache reads and writes")
  .option("--quiet", "suppress progress output")
  .option("--json", "alias for --output-format json")
  .option("--output-format <format>", "text, json, or stream-json")
  .option("--fix-prompt", "append fix prompt")
  .option("--prompt <text>", "one-run author instructions")
  .option("--model <overrides>", "stage=model overrides")
  .option("--all", "review all tracked uncommitted changes")
  .option("--tui", "show live TUI when stdout is a TTY")
  .option("--theme <name>", "TUI theme")
  .option("--strict-theme", "reject theme contrast repairs")
  .action(async (opts, cmd) => {
    const outputFormat = parseOutputFormat(opts.outputFormat, opts.json);
    const tui = opts.tui === true && process.stdout.isTTY;
    if (opts.tui && !process.stdout.isTTY)
      console.error("warning: --tui ignored because stdout is not a TTY");
    const modelOverrides = opts.model ? parseModelOverrides(opts.model) : undefined;
    const cfg = await loadConfig(cmd.optsWithGlobals().config);
    const launch = await prepareTui(tui, opts, cfg, cmd, opts.repo);
    const review = (input: { runId?: string; state?: StateDb; signal?: AbortSignal }) =>
      runLocalReview({
        mode: opts.all ? "changes" : "staged",
        repo: opts.repo,
        failOn: opts.failOn,
        profile: parseProfileName(opts.profile),
        force: opts.force,
        fresh: opts.fresh,
        noCache: opts.cache === false,
        quiet: opts.quiet,
        outputFormat: tui ? "text" : outputFormat,
        fixPrompt: opts.fixPrompt,
        prompt: opts.prompt,
        modelOverrides,
        config: cfg,
        configDir: selectedConfigDir(cmd),
        ...(tui ? {} : { stdout: console.log, stderr: console.error }),
        ...input,
      });
    const result = tui
      ? await runReviewWithTui({
          repo: opts.repo,
          repoPaths: await tuiRepoPaths(cfg, opts.repo),
          config: cfg,
          configDir: selectedConfigDir(cmd),
          theme: requireTuiLaunch(launch).theme,
          themePicker: requireTuiLaunch(launch).picker,
          review,
        })
      : await review({});
    process.exitCode =
      "status" in result ? (result.status === "aborted" ? 130 : result.value.exitCode) : result.exitCode;
  });

program
  .command("commit <ref>")
  .description("review a single commit, local report only")
  .option("--repo <path>")
  .option("--fail-on <severity>")
  .option("--profile <name>", "review profile")
  .option("--force", "allow plans over review.max_planned_runs and bypass trivial skip")
  .option("--fresh", "skip cached chunk results")
  .option("--no-cache", "disable chunk cache reads and writes")
  .option("--quiet", "suppress progress output")
  .option("--json", "alias for --output-format json")
  .option("--output-format <format>", "text, json, or stream-json")
  .option("--fix-prompt", "append fix prompt")
  .option("--prompt <text>", "one-run author instructions")
  .option("--model <overrides>", "stage=model overrides")
  .option("--tui", "show live TUI when stdout is a TTY")
  .option("--theme <name>", "TUI theme")
  .option("--strict-theme", "reject theme contrast repairs")
  .action(async (ref, opts, cmd) => {
    const outputFormat = parseOutputFormat(opts.outputFormat, opts.json);
    const tui = opts.tui === true && process.stdout.isTTY;
    if (opts.tui && !process.stdout.isTTY)
      console.error("warning: --tui ignored because stdout is not a TTY");
    const modelOverrides = opts.model ? parseModelOverrides(opts.model) : undefined;
    const cfg = await loadConfig(cmd.optsWithGlobals().config);
    const launch = await prepareTui(tui, opts, cfg, cmd, opts.repo);
    const review = (input: { runId?: string; state?: StateDb; signal?: AbortSignal }) =>
      runLocalReview({
        mode: "commit",
        ref,
        repo: opts.repo,
        failOn: opts.failOn,
        profile: parseProfileName(opts.profile),
        force: opts.force,
        fresh: opts.fresh,
        noCache: opts.cache === false,
        quiet: opts.quiet,
        outputFormat: tui ? "text" : outputFormat,
        fixPrompt: opts.fixPrompt,
        prompt: opts.prompt,
        modelOverrides,
        config: cfg,
        configDir: selectedConfigDir(cmd),
        ...(tui ? {} : { stdout: console.log, stderr: console.error }),
        ...input,
      });
    const result = tui
      ? await runReviewWithTui({
          repo: opts.repo,
          repoPaths: await tuiRepoPaths(cfg, opts.repo),
          config: cfg,
          configDir: selectedConfigDir(cmd),
          theme: requireTuiLaunch(launch).theme,
          themePicker: requireTuiLaunch(launch).picker,
          review,
        })
      : await review({});
    process.exitCode =
      "status" in result ? (result.status === "aborted" ? 130 : result.value.exitCode) : result.exitCode;
  });

program
  .command("changes")
  .description("review all tracked uncommitted changes, local report only")
  .option("--repo <path>")
  .option("--fail-on <severity>")
  .option("--profile <name>", "review profile")
  .option("--force", "allow plans over review.max_planned_runs and bypass trivial skip")
  .option("--fresh", "skip cached chunk results")
  .option("--no-cache", "disable chunk cache reads and writes")
  .option("--quiet", "suppress progress output")
  .option("--json", "alias for --output-format json")
  .option("--output-format <format>", "text, json, or stream-json")
  .option("--fix-prompt", "append fix prompt")
  .option("--prompt <text>", "one-run author instructions")
  .option("--model <overrides>", "stage=model overrides")
  .action(async (opts, cmd) => {
    const outputFormat = parseOutputFormat(opts.outputFormat, opts.json);
    const modelOverrides = opts.model ? parseModelOverrides(opts.model) : undefined;
    const cfg = await loadConfig(cmd.optsWithGlobals().config);
    const result = await runLocalReview({
      mode: "changes",
      repo: opts.repo,
      failOn: opts.failOn,
      profile: parseProfileName(opts.profile),
      force: opts.force,
      fresh: opts.fresh,
      noCache: opts.cache === false,
      quiet: opts.quiet,
      outputFormat,
      fixPrompt: opts.fixPrompt,
      prompt: opts.prompt,
      modelOverrides,
      config: cfg,
      configDir: selectedConfigDir(cmd),
      stdout: console.log,
      stderr: console.error,
    });
    process.exitCode = result.exitCode;
  });
program
  .command("poll")
  .description("review open PRs with new commits for every repo with poll=true, then sync feedback")
  .option("--once", "single pass (launchd mode)")
  .option("--install", "install launchd poller")
  .option("--uninstall", "uninstall launchd poller")
  .option("--model <overrides>", "stage=model overrides")
  .action(async (opts, cmd) => {
    const modelOverrides = opts.model ? parseModelOverrides(opts.model) : undefined;
    const configPath = cmd.optsWithGlobals().config;
    const chosen = [opts.once, opts.install, opts.uninstall].filter(Boolean).length;
    if (chosen > 1) throw new Error("choose only one poll mode");
    if (opts.install) {
      console.log(
        `installed ${await installLaunchd({ ...(await launchdCommand()), ...(configPath ? { configPath: expandPath(configPath) } : {}) })}`,
      );
      return;
    }
    if (opts.uninstall) {
      await removeLaunchd();
      console.log("uninstalled launchd poller");
      return;
    }
    const cfg = await loadConfig(configPath ? expandPath(configPath) : undefined);
    const pollOptions = { stdout: console.log, modelOverrides, configDir: selectedConfigDir(cmd) };
    if (opts.once) {
      const result = await runPollOnce(cfg, pollOptions);
      emitDiagnostics(result, console.error);
      process.exitCode = result.diagnostics.some((item) => item.scope === "repo" && item.repo === "*")
        ? 1
        : 0;
      return;
    }
    await runPollLoop(cfg, pollOptions);
  });

const webhook = program
  .command("webhook")
  .description("GitHub webhooks: receive-only, acknowledgements or guarded execution");
webhook
  .command("retry <repo> <pr> <comment-id>")
  .description("retry terminal reply, acknowledgement and eyes cleanup only")
  .action(async (repo: string, pr: string, commentId: string) => {
    process.exitCode = await runWebhookRetry(repo, pr, commentId);
  });
webhook
  .command("serve")
  .description("receive webhooks only by default; optionally acknowledge or execute commands")
  .option("--ack-only", "add reactions and replies without model calls")
  .option("--execute", "run authorized commands under all guards")
  .action(async (opts, cmd) => {
    // Refuse future modes before loading config or opening any external boundary.
    validateWebhookMode(opts);
    const configPath = cmd.optsWithGlobals().config;
    const cfg = await loadConfig(configPath ? expandPath(configPath) : undefined);
    process.exitCode = await runWebhookServe(cfg, opts);
  });
webhook
  .command("status")
  .description("show local webhook delivery counts and recent metadata")
  .option("--output-format <format>", "text or json", "text")
  .action(async (opts) => {
    if (opts.outputFormat !== "text" && opts.outputFormat !== "json")
      throw new Error("webhook status --output-format must be text or json");
    await runWebhookStatus({ outputFormat: opts.outputFormat, stdout: console.log });
    process.exitCode = 0;
  });

const runs = program
  .command("runs")
  .description("list recent review runs and token costs")
  .option("--days <days>", "lookback days", "7")
  .option("--repo <repo>", "repository key")
  .option("--json", "emit JSON")
  .action(async (opts) => {
    const days = Number(opts.days);
    if (!Number.isInteger(days) || days <= 0) throw new Error("--days must be a positive integer");
    const result = await runRunsCommand({ days, repo: opts.repo, json: opts.json, stdout: console.log });
    process.exitCode = result.exitCode;
  });
runs
  .command("inspect <run-id>")
  .description("inspect recorded metadata; no source or prompts")
  .option("--include-output", "include retained redacted/capped final reviewer responses")
  .action(async (runId, opts) => {
    process.exitCode = (
      await runRunsInspectCommand({ runId, includeOutput: opts.includeOutput, stdout: console.log })
    ).exitCode;
  });

const decisions = program.command("decisions").description("inspect local decision data");
decisions
  .command("export")
  .description("write labeled decision data as JSONL")
  .requiredOption("--question <id>", "gate, second_sample, verify_prefilter, or reply")
  .option("--since <date>", "UTC date or ISO timestamp with explicit offset")
  .action(async (opts) => {
    const result = await runDecisionsExportCommand({
      question: parseDecisionQuestion(opts.question),
      ...(opts.since ? { since: parseDecisionSince(opts.since) } : {}),
      stdout: console.log,
    });
    process.exitCode = result.exitCode;
  });
decisions
  .command("setup")
  .description("install a local Laya ONNX typed-decisions bundle")
  .requiredOption("--backend <backend>", "must be laya-onnx")
  .requiredOption("--from <local-path>", "local exported Laya bundle directory")
  .option("--model-dir <dir>", "destination directory")
  .action(async (opts, cmd) => {
    const config = await loadConfig(cmd.optsWithGlobals().config);
    const modelDir = expandPath(
      opts.modelDir ?? config.decisions.onnx?.model_dir ?? "~/.cache/revu/laya-onnx/typed-decisions",
    );
    const result = await runDecisionsSetupCommand({
      backend: opts.backend,
      from: opts.from,
      modelDir,
      stdout: console.log,
    });
    process.exitCode = result.exitCode;
  });

const bench = program.command("bench").description("record and score inline review-thread benchmarks");
bench.addHelpText("after", "\nUses inline review threads only, not review bodies or issue comments.");
bench
  .command("record <pr>")
  .description("create a golden from current inline review threads; never overwrites")
  .option("--repo <path>", "repo path (default: cwd)")
  .action(async (pr, opts, cmd) => {
    const result = await runBenchRecordCommand({
      pr: parsePrNumber(pr),
      repo: opts.repo,
      config: await loadConfig(cmd.optsWithGlobals().config),
      stdout: console.log,
    });
    process.exitCode = result.exitCode;
  });
bench
  .command("score <pr>")
  .description("score a complete full PR snapshot against the current golden")
  .option("--run <id>", "exact run id")
  .option("--repo <path>", "repo path (default: cwd)")
  .option("--json", "emit JSON")
  .addHelpText("after", "\nUses inline review threads only, not review bodies or issue comments.")
  .action(async (pr, opts, cmd) => {
    const result = await runBenchScoreCommand({
      pr: parsePrNumber(pr),
      repo: opts.repo,
      run: opts.run,
      json: opts.json,
      config: await loadConfig(cmd.optsWithGlobals().config),
      stdout: console.log,
    });
    process.exitCode = result.exitCode;
  });

program
  .command("feedback [pr]")
  .description("classify replies on revu comments, extract learnings, ack and resolve")
  .option("--repo <path>")
  .option("--model <overrides>", "stage=model overrides")
  .action(async (prValue, opts, cmd) => {
    const modelOverrides = opts.model ? parseModelOverrides(opts.model) : undefined;
    const cfg = await loadConfig(cmd.optsWithGlobals().config);
    const result = await runFeedbackCommand({
      ...(prValue ? { pr: parsePrNumber(prValue) } : {}),
      repo: opts.repo,
      config: cfg,
      configDir: selectedConfigDir(cmd),
      stdout: console.log,
      modelOverrides,
    });
    process.exitCode = result.exitCode;
  });

const learnings = program.command("learnings").description("manage learnings");
// These offline commands never construct configured model, GitHub or Hindsight providers.
const localLearningJson =
  process.argv.includes("--json") &&
  process.argv.includes("learnings") &&
  ["propose", "apply", "propose-miss", "apply-miss", "list-misses"].some((kind) =>
    process.argv.includes(kind),
  );
for (const kind of ["propose", "apply"] as const) {
  const command = learnings
    .command(kind === "propose" ? "propose <run-id> <finding-id>" : "apply <proposal-file>")
    .description(
      kind === "propose"
        ? "preview a read-only local false-positive learning"
        : "save an explicitly confirmed local false-positive learning",
    )
    .requiredOption("--repo <path>")
    .option("--json", "emit one versioned JSON envelope");
  if (kind === "propose")
    command
      .requiredOption("--reason <text>")
      .requiredOption("--evidence <text>")
      .requiredOption("--statement <text>");
  else command.requiredOption("--confirm <digest>");
  if (localLearningJson) command.exitOverride().configureOutput({ writeErr: () => {} });
  command.action(async (...args: unknown[]) => {
    const { proposeLocalLearning, applyLocalLearning, readLearningProposal } = await import(
      "./learning-proposal.ts"
    );
    const cmd = args.at(-1) as Command;
    const opts = cmd.opts();
    const config = await loadConfig(cmd.optsWithGlobals().config);
    const result =
      kind === "propose"
        ? await proposeLocalLearning({
            config,
            repo: opts.repo,
            runId: args[0] as string,
            findingId: args[1] as string,
            reason: opts.reason,
            evidence: opts.evidence,
            statement: opts.statement,
          })
        : await applyLocalLearning({
            config,
            repo: opts.repo,
            proposal: await readLearningProposal(args[0] as string),
            confirm: opts.confirm,
          });
    console.log(JSON.stringify(result));
    process.exitCode = "exitCode" in result ? result.exitCode : 0;
  });
}

for (const kind of ["propose-miss", "apply-miss", "list-misses"] as const) {
  const command = learnings
    .command(
      kind === "propose-miss"
        ? "propose-miss <run-id>"
        : kind === "apply-miss"
          ? "apply-miss <proposal-file>"
          : kind,
    )
    .description("offline operator-confirmed missed-finding feedback")
    .requiredOption("--repo <path>")
    .option("--json", "emit one versioned JSON envelope");
  if (kind === "propose-miss")
    command
      .requiredOption("--file <path>")
      .requiredOption("--line <n>")
      .option("--end-line <n>")
      .requiredOption("--commit <sha>")
      .requiredOption("--source <source>")
      .requiredOption("--external-ref <url-or-id>")
      .requiredOption("--title <text>")
      .requiredOption("--reason <text>")
      .requiredOption("--evidence <text>")
      .option("--statement <text>")
      .option("--stage <stage>")
      .option(
        "--distinct <finding-id>",
        "assert overlapping finding is distinct (repeatable)",
        (value: string, previous: string[]) => [...previous, value],
        [],
      );
  if (kind === "apply-miss") command.requiredOption("--confirm <digest>");
  if (localLearningJson) command.exitOverride().configureOutput({ writeErr: () => {} });
  command.action(async (...args: unknown[]) => {
    const cmd = args.at(-1) as Command;
    const opts = cmd.opts();
    const config = await loadConfig(cmd.optsWithGlobals().config);
    const { proposeMiss, readMissProposal } = await import("./missed-finding.ts");
    const { applyMiss, listMisses } = await import("./missed-finding-records.ts");
    const result =
      kind === "propose-miss"
        ? await proposeMiss({
            config,
            repo: opts.repo,
            runId: args[0] as string,
            file: opts.file,
            line: Number(opts.line),
            ...(opts.endLine !== undefined ? { endLine: Number(opts.endLine) } : {}),
            commit: opts.commit,
            source: opts.source,
            externalRef: opts.externalRef,
            title: opts.title,
            reason: opts.reason,
            evidence: opts.evidence,
            statement: opts.statement,
            stage: opts.stage,
            distinct: opts.distinct,
          })
        : kind === "apply-miss"
          ? await applyMiss({
              config,
              repo: opts.repo,
              proposal: await readMissProposal(args[0] as string),
              confirm: opts.confirm,
            })
          : await listMisses({ config, repo: opts.repo });
    console.log(JSON.stringify(result));
    process.exitCode = "exitCode" in result ? result.exitCode : 0;
  });
}
learnings
  .command("list")
  .option("--repo <path>")
  .option("--scan", "use the scan-owner directory store at --repo (or cwd), not canonical review storage")
  .option("--rule <id>")
  .action(async (opts, cmd) => {
    const cfg = await loadConfig(cmd.optsWithGlobals().config);
    const result = await listLearningsCommand({
      repo: opts.repo,
      scan: opts.scan === true,
      rule: opts.rule,
      config: cfg,
      stdout: console.log,
    });
    process.exitCode = result.exitCode;
  });
learnings
  .command("rm <id>")
  .option("--repo <path>")
  .option("--scan", "use the scan-owner directory store at --repo (or cwd), not canonical review storage")
  .action(async (id, opts, cmd) => {
    const cfg = await loadConfig(cmd.optsWithGlobals().config);
    const result = await removeLearningCommand({
      id,
      repo: opts.repo,
      scan: opts.scan === true,
      config: cfg,
      stdout: console.log,
    });
    process.exitCode = result.exitCode;
  });
learnings
  .command("edit <id>")
  .option("--repo <path>")
  .option("--scan", "use the scan-owner directory store at --repo (or cwd), not canonical review storage")
  .option("--statement <text>")
  .option("--scope <scope>")
  .option("--pattern <glob>")
  .option("--rule <id>")
  .action(async (id, opts, cmd) => {
    const config = await loadConfig(cmd.optsWithGlobals().config);
    if (!opts.statement || !opts.scope || !opts.pattern)
      throw new Error("--statement, --scope, and --pattern are required");
    const result = await editLearningCommand({
      id,
      repo: opts.repo,
      scan: opts.scan === true,
      config,
      fields: {
        statement: opts.statement,
        scope: opts.scope,
        pattern: opts.pattern,
        ...(opts.rule !== undefined ? { rule_id: opts.rule } : {}),
      },
      stdout: console.log,
    });
    process.exitCode = result.exitCode;
  });
learnings
  .command("promote <id>")
  .option("--repo <path>")
  .option("--scan", "use the scan-owner directory store at --repo (or cwd), not canonical review storage")
  .option("--yes", "apply after printing the diff")
  .action(async (id, opts, cmd) => {
    const config = await loadConfig(cmd.optsWithGlobals().config);
    const result = await promoteLearningCommand({
      id,
      repo: opts.repo,
      scan: opts.scan === true,
      config,
      confirm: () => opts.yes === true,
      stdout: console.log,
    });
    process.exitCode = result.exitCode;
  });
learnings
  .command("conflicts")
  .option("--repo <path>")
  .option("--scan", "use the scan-owner directory store at --repo (or cwd), not canonical review storage")
  .action(async (opts, cmd) => {
    const config = await loadConfig(cmd.optsWithGlobals().config);
    const result = await assessLearningConflicts({
      repo: opts.repo,
      scan: opts.scan === true,
      config,
      runner: createRunner(config),
    });
    console.log(JSON.stringify(result));
    process.exitCode = result.status === "error" ? 1 : 0;
  });

const rules = program
  .command("rules")
  .description("show which .revu.yaml rules, with CodeRabbit fallback, match the given files");
rules
  .command("migrate")
  .description("migrate CodeRabbit rules into .revu.yaml")
  .option("--dir <path>", "directory under the repository to migrate")
  .option("--yes", "approve the migration without a prompt")
  .action(async (opts, cmd) => {
    const configPath = cmd.optsWithGlobals().config ? expandPath(cmd.optsWithGlobals().config) : undefined;
    const config = await loadConfig(configPath);
    const input = process.stdin.isTTY
      ? createInterface({ input: process.stdin, output: process.stdout })
      : undefined;
    try {
      await runRulesMigrateCommand({
        repo: process.cwd(),
        dir: opts.dir,
        config,
        ...(configPath ? { configPath } : {}),
        interactive: opts.yes === true || cmd.optsWithGlobals().yes === true || input !== undefined,
        confirm: async (prompt) =>
          opts.yes === true ||
          cmd.optsWithGlobals().yes === true ||
          ((await input?.question(prompt)) ?? "").trim().toLowerCase() === "y",
        stdout: console.log,
      });
    } finally {
      input?.close();
    }
  });
rules
  .option("--yes", "create a repository .revu.yaml without a prompt")
  .argument("<files...>")
  .option("--repo <path>")
  .action(async (files: string[], opts, cmd) => {
    const configPath = cmd.optsWithGlobals().config ? expandPath(cmd.optsWithGlobals().config) : undefined;
    const cfg = await loadConfig(configPath);
    const repo = await canonicalPath(opts.repo ? expandPath(opts.repo) : process.cwd());
    const hasRepoConfig = await resolveRepoConfig(".revu.yaml", async (path) =>
      readFile(`${repo}/${path}`, "utf8").catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }),
    );
    if (!hasRepoConfig) {
      const input = process.stdin.isTTY
        ? createInterface({ input: process.stdin, output: process.stdout })
        : undefined;
      try {
        await runInitRepo({
          repo,
          interactive: opts.yes === true || input !== undefined,
          confirm: async (path) =>
            opts.yes === true ||
            ((await input?.question(`create ${path}? [y/N] `)) ?? "").trim().toLowerCase() === "y",
          stdout: console.log,
        });
      } finally {
        input?.close();
      }
    }
    const base = await gitOut(repo, ["rev-parse", "HEAD"]);
    const configuredRepo = (
      await Promise.all(
        cfg.repos.map(async (item) => ((await canonicalPath(item.path)) === repo ? item : undefined)),
      )
    ).find(Boolean);
    const runtime = await resolveRepoRuntimeConfig(cfg, configuredRepo, repo);
    const repoConfig = runtime.repo;
    const selected = await selectReviewInput(
      {
        repo,
        cwd: repo,
        mode: "branch",
        base_sha: base,
        head_sha: base,
        changed_files: files.map(normalizeArgPath),
        hunks: [],
      },
      {
        reviewIgnore: cfg.review.ignore,
        ...(repoConfig?.ignore !== undefined ? { repoIgnore: repoConfig.ignore } : {}),
      },
    );
    const excluded = new Map(selected.excluded.map((item) => [item.file, item.source]));
    const resolvedRules = await matchRulesWithDiagnostics(repo, selected.input.changed_files, undefined, {
      baseSha: base,
      agentsMdRules: cfg.review.agents_md_rules,
    });
    for (const file of files) {
      const normalized = normalizeArgPath(file);
      const source = excluded.get(normalized);
      if (source) {
        console.log(`${file}: excluded by ${source}`);
        continue;
      }
      const matched = resolvedRules.rules.get(normalized) ?? [];
      console.log(`${file}: ${matched.length} rule${matched.length === 1 ? "" : "s"}`);
      for (const rule of matched) console.log(`  - ${rule.rule_id} (${rule.source})`);
    }
    for (const diagnostic of new Set([
      ...selected.diagnostics,
      ...runtime.diagnostics,
      ...resolvedRules.diagnostics,
    ]))
      console.error(diagnostic);
  });

const cache = program.command("cache").description("manage local chunk cache");
cache
  .command("clear")
  .description("clear cached chunk results")
  .option("--repo <path>", "clear only this repository")
  .action(async (opts) => {
    if (opts.repo !== undefined && !opts.repo.trim()) throw new Error("--repo must not be empty");
    const repo = opts.repo === undefined ? undefined : await cacheRepoKey(opts.repo);
    const state = await StateDb.open(defaultStatePath());
    try {
      const cleared = state.clearChunkResults(repo);
      console.log(`cleared ${cleared} cached result${cleared === 1 ? "" : "s"}`);
    } finally {
      state.close();
    }
  });

async function cacheRepoKey(path: string): Promise<string> {
  const repo = await canonicalPath(expandPath(path));
  try {
    return parseGithubOrigin(await gitOut(repo, ["config", "--get", "remote.origin.url"]));
  } catch {
    return `local/${createHash("sha1").update(repo).digest("hex").slice(0, 12)}`;
  }
}

program
  .command("prune")
  .description("remove empty stale temporary worktree directories; --database opts into artifact maintenance")
  .option("--dry-run", "report removals without changing anything")
  .option("--database", "prune expired database inputs and reviewer outputs (bounded batch)")
  .option("--compact", "database-only VACUUM; stop all Revu processes first")
  .option("--confirm", "confirm idle-only manual database compaction")
  .action(async (opts, command) => {
    if (!opts.database && (opts.compact || opts.confirm))
      throw new Error("--compact/--confirm require --database");
    if (opts.confirm && !opts.compact) throw new Error("--confirm requires --compact");
    if (opts.database) {
      const { runDatabasePrune } = await import("./database-maintenance.ts");
      const path = command.optsWithGlobals().config;
      await runDatabasePrune({
        configPath: path ? expandPath(path) : undefined,
        dryRun: opts.dryRun,
        compact: opts.compact,
        confirm: opts.confirm,
      });
    } else {
      process.exitCode = (await runPrune({ dryRun: opts.dryRun === true })).failed.length ? 1 : 0;
    }
  });

program
  .command("doctor")
  .description("check gh auth, Direct runner, providers, optional documentation, and recent token use")
  .option("--model-probe <provider/model>", "run one isolated correctness probe")
  .option("--documentation-probe", "probe Context7 with a fixed public example")
  .option(
    "--deep",
    "load selected ONNX bundle and run a smoke test; explicitly opted-in owner subscription probe",
  )
  .option("--endpoint <names...>", "explicit Codex endpoints for --deep; no paid fallback")
  .action(async (opts, cmd) => {
    const configPath = cmd.optsWithGlobals().config ? expandPath(cmd.optsWithGlobals().config) : undefined;
    const result = await runDoctor({
      ...(configPath ? { configPath } : {}),
      ...(opts.modelProbe ? { modelProbe: opts.modelProbe } : {}),
      ...(opts.documentationProbe ? { documentationProbe: true } : {}),
      ...(opts.deep ? { deep: true } : {}),
      ...(opts.endpoint ? { codexEndpoints: opts.endpoint } : {}),
    });
    console.log(result.text);
    process.exitCode = result.ok ? 0 : 1;
  });

export async function executablePath(): Promise<string> {
  return realpath(process.execPath);
}

async function gitOut(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, env: sanitizedChildEnv(), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(stderr.trim() || `git ${args.join(" ")} failed`);
  return stdout.trimEnd();
}
function normalizeArgPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

export async function withDecisionClientLifetime<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } finally {
    try {
      await closeDecisionClients();
    } catch {
      console.error("warning: decision backend cleanup failed");
    }
  }
}

if (import.meta.main) {
  withDecisionClientLifetime(() => program.parseAsync()).catch((err: unknown) => {
    if (localLearningJson) {
      const code = (err as { code?: string }).code;
      if (code === "commander.helpDisplayed") {
        process.exitCode = 0;
        return;
      }
      console.log(
        JSON.stringify({
          version: 1,
          status: "failed",
          error: (err instanceof Error ? err.message : String(err)).slice(0, 2000),
          exitCode: 1,
        }),
      );
      process.exitCode = 1;
      return;
    }
    // Forced exit can discard piped stderr; wait for the diagnostic write to finish.
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`, () => {
      process.exit(
        err instanceof CodexOAuthCancelled ||
          err instanceof WebhookStartupRefusal ||
          err instanceof WebhookSecretError
          ? err.exitCode
          : 1,
      );
    });
  });
}
