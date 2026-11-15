import { type Config, loadConfig, resolveRepoRuntimeConfig } from "../config.ts";
import { git } from "../input/git.ts";
import { LearningStore } from "../memory/learnings.ts";
import { canonicalPath, parseGithubOrigin } from "../path.ts";
import {
  type MigrationPreview,
  applyRulesMigration,
  confirmRulesMigration,
  finalizeRulesMigration,
  inspectRulesMigrationReceipt,
  planRulesMigration,
  recoverRulesMigration,
} from "./rules-migrate.ts";

export interface RulesMigrateCommandDeps {
  repo?: string;
  dir?: string;
  interactive?: boolean;
  confirm?: (prompt: string) => Promise<boolean> | boolean;
  stdout?: (text: string) => void;
  config?: Config;
  configPath?: string;
}

export async function runRulesMigrateCommand(deps: RulesMigrateCommandDeps = {}) {
  const repo = await canonicalPath(deps.repo ?? process.cwd());
  const store = await effectiveLearningStore(repo, deps);
  const stdout = deps.stdout ?? console.log;
  const receipt = await inspectRulesMigrationReceipt(repo, store);
  if (receipt.status === "pending") {
    const recovered = await recoverRulesMigration(repo, store);
    stdout(
      `rules migration recovered: ${recovered.configs.length} configuration${recovered.configs.length === 1 ? "" : "s"}`,
    );
    return recovered;
  }
  const plan = await planRulesMigration({
    repo,
    ...(deps.dir ? { dir: deps.dir } : {}),
    learningStore: store,
  });
  const confirmation = await confirmRulesMigration(plan, {
    configs: plan.configs.map((config) => config.destination),
  });
  printPreview(confirmation.preview, stdout);
  const confirmed =
    (deps.interactive ?? process.stdin.isTTY) &&
    (await deps.confirm?.("apply rules migration? [y/N] ")) === true;
  const finalized = await finalizeRulesMigration(confirmation, confirmed);
  if (finalized.status === "aborted") {
    stdout("rules migration aborted");
    return finalized;
  }
  const applied = await applyRulesMigration(finalized);
  stdout(
    `rules migration complete: ${applied.configs.length} configuration${applied.configs.length === 1 ? "" : "s"}`,
  );
  return applied;
}

async function effectiveLearningStore(repo: string, deps: RulesMigrateCommandDeps) {
  const config = deps.config ?? (await loadConfig(deps.configPath));
  const repoKey = parseGithubOrigin(await git(repo, ["config", "--get", "remote.origin.url"]));
  const configured = config.repos.find((item) => item.path === repo);
  const runtime = await resolveRepoRuntimeConfig(config, configured, repo);
  const effective = runtime.repo;
  return LearningStore.forRepo(effective?.learnings ?? "user", repoKey, repo);
}

function printPreview(preview: MigrationPreview, stdout: (text: string) => void) {
  for (const config of preview.configs) stdout(config.diff);
  if (preview.learning) stdout(preview.learning.diff);
  for (const diagnostic of preview.diagnostics) stdout(`diagnostic: ${diagnostic}`);
}
