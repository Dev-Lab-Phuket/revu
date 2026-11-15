import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, lstatSync, realpathSync } from "node:fs";
import { link, lstat, mkdir, open, readFile, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import picomatch from "picomatch";
import YAML from "yaml";
import { sanitizedChildEnv } from "../child-env.ts";
import {
  LearningStore,
  atomicWriteText,
  parseStrictLearningText,
  readStrictLearningSnapshot,
  withFilesystemLock,
  withMutationLock,
} from "../memory/learnings.ts";
import { parseCoderabbitConfig, ruleId } from "../rules/coderabbit.ts";
import { resolveRepoConfig } from "../rules/config.ts";

export const RULES_MIGRATE_SCHEMA =
  "https://raw.githubusercontent.com/Dev-Lab-Phuket/revu/main/docs/revu.schema.json";
export const RULES_MIGRATE_MANIFEST = ".revu/rules-migrate-v1.json";
type Hash = string | null;
export interface ReadSetEntry {
  path: string;
  hash: Hash;
}
export interface MigrationConfig {
  source: string;
  sourceHash: string;
  destination: string;
  beforeHash: null;
  afterHash: string;
  afterText: string;
  completed: boolean;
}
export interface MigrationPlan {
  version: 1;
  repoRoot: string;
  scope: string;
  status: "pending" | "complete";
  readSet: ReadSetEntry[];
  inventoryHash: string;
  learningStore: { path: string; beforeHash: Hash; afterHash: Hash; afterText: string | null };
  configs: MigrationConfig[];
  diagnostics: string[];
}
export interface MigrationPreview {
  configs: Array<MigrationConfig & { diff: string }>;
  learning: { diff: string } | undefined;
  diagnostics: string[];
}
export interface MigrationConfirmation {
  plan: MigrationPlan;
  preview: MigrationPreview;
  acceptedConfigs: string[];
}
export interface MigrationAborted {
  status: "aborted";
}
export interface RulesMigrateOptions {
  repo: string;
  dir?: string;
  learningStore?: LearningStore | string;
}
export interface MigrationAcceptance {
  configs: readonly string[];
}
export type MigrationReceipt =
  | { status: "absent" }
  | { status: "pending"; plan: MigrationPlan }
  | { status: "complete"; plan: MigrationPlan };
const trustedStores = new WeakMap<object, string>();
const previewBefore = new WeakMap<object, string | null>();
const confirmationDigests = new WeakMap<object, string>();
const authorizedPlans = new WeakMap<object, string>();
const LCS_CELL_BUDGET = 100_000;
export const __rulesMigrateTestHooks: {
  afterManifest: (() => void | Promise<void>) | undefined;
  afterLearningWrite: (() => void | Promise<void>) | undefined;
  beforePublish: (() => void | Promise<void>) | undefined;
  beforeLink: (() => void | Promise<void>) | undefined;
  beforeDirectorySync: (() => void | Promise<void>) | undefined;
  afterOutputFileSync: (() => void | Promise<void>) | undefined;
  afterOutputDurability: (() => void | Promise<void>) | undefined;
  afterLink: (() => void | Promise<void>) | undefined;
  beforeProgressWrite: (() => void | Promise<void>) | undefined;
  afterConfigs: (() => void | Promise<void>) | undefined;
  beforeComplete: (() => void | Promise<void>) | undefined;
} = {
  afterManifest: undefined,
  afterLearningWrite: undefined,
  beforePublish: undefined,
  beforeLink: undefined,
  beforeDirectorySync: undefined,
  afterOutputFileSync: undefined,
  afterOutputDurability: undefined,
  afterLink: undefined,
  beforeProgressWrite: undefined,
  afterConfigs: undefined,
  beforeComplete: undefined,
};

export async function planRulesMigration(opts: RulesMigrateOptions): Promise<MigrationPlan> {
  const repoRoot = await canonicalRoot(opts.repo);
  const scope = await canonicalScope(repoRoot, opts.dir);
  const store = await canonicalStore(opts.learningStore, repoRoot);
  const inventory = await inventoryRepo(repoRoot);
  const diagnostics: string[] = [];
  for (const config of inventory.configs.filter((config) => config.error))
    diagnostics.push(`${relative(repoRoot, config.path)}: ${config.error}`);
  const configs = (await migrationCandidates(inventory, scope))
    .flatMap((config) => planConfig(config))
    .sort((a, b) => a.destination.localeCompare(b.destination));
  const snapshot = await readStrictLearningSnapshot(store.path);
  const learning =
    snapshot.text === undefined
      ? undefined
      : await rewriteLearnings(snapshot.text, snapshot.learnings, inventory, configs, scope, diagnostics);
  const plan = makePlan(
    repoRoot,
    scope,
    store.path,
    inventory,
    configs,
    snapshot.text,
    learning,
    diagnostics,
  );
  trustedStores.set(plan, store.path);
  previewBefore.set(plan, snapshot.text ?? null);
  return plan;
}
export const buildRulesMigrationPlan = planRulesMigration;

export function previewRulesMigration(plan: MigrationPlan): MigrationPreview {
  validateMigrationManifest(plan, trustedStores.get(plan));
  return {
    configs: plan.configs.map((config) => ({
      ...config,
      diff: diff(null, config.afterText, config.destination),
    })),
    learning:
      plan.learningStore.beforeHash === plan.learningStore.afterHash
        ? undefined
        : {
            diff: diff(
              previewBefore.get(plan) ?? null,
              plan.learningStore.afterText,
              plan.learningStore.path,
            ),
          },
    diagnostics: plan.diagnostics,
  };
}

export async function confirmRulesMigration(
  plan: MigrationPlan,
  acceptance: MigrationAcceptance,
): Promise<MigrationConfirmation> {
  const store = trustedStores.get(plan);
  if (!store) throw new Error("unauthorized learning store");
  validateMigrationManifest(plan, store);
  if (!exactKeys(acceptance, ["configs"]) || !Array.isArray(acceptance.configs))
    throw new Error("invalid migration acceptance");
  const selected = new Set(acceptance.configs);
  if (
    selected.size !== acceptance.configs.length ||
    [...selected].some((path) => !plan.configs.some((config) => config.destination === path))
  )
    throw new Error("invalid migration acceptance");
  const scope = await canonicalScope(plan.repoRoot, plan.scope);
  const inventory = await inventoryRepo(plan.repoRoot);
  if (inventory.digest !== plan.inventoryHash || !sameReadSet(inventory.readSet, plan.readSet))
    throw new Error("migration changed; re-preview");
  const snapshot = await readStrictLearningSnapshot(store);
  if ((snapshot.text === undefined ? null : hash(snapshot.text)) !== plan.learningStore.beforeHash)
    throw new Error("migration changed; re-preview");
  const configs = plan.configs.filter((config) => selected.has(config.destination));
  const diagnostics = [...plan.diagnostics];
  const learning =
    snapshot.text === undefined
      ? undefined
      : await rewriteLearnings(snapshot.text, snapshot.learnings, inventory, configs, scope, diagnostics);
  const finalPlan = makePlan(
    plan.repoRoot,
    scope,
    store,
    inventory,
    configs,
    snapshot.text,
    learning,
    diagnostics,
  );
  trustedStores.set(finalPlan, store);
  previewBefore.set(finalPlan, snapshot.text ?? null);
  const confirmation = {
    plan: finalPlan,
    preview: previewRulesMigration(finalPlan),
    acceptedConfigs: configs.map((config) => config.destination),
  };
  confirmationDigests.set(confirmation, planDigest(finalPlan));
  return confirmation;
}

export async function finalizeRulesMigration(
  confirmation: MigrationConfirmation,
  confirmed: boolean,
): Promise<MigrationPlan | MigrationAborted> {
  const plan = confirmation.plan;
  if (!confirmed) {
    authorizedPlans.delete(plan);
    return { status: "aborted" };
  }
  const expected = confirmationDigests.get(confirmation);
  if (!expected || expected !== planDigest(plan)) throw new Error("unconfirmed migration plan");
  const store = trustedStores.get(plan);
  if (!store) throw new Error("unauthorized learning store");
  validateMigrationManifest(plan, store);
  const inventory = await inventoryRepo(plan.repoRoot);
  const snapshot = await readStrictLearningSnapshot(store);
  if (
    inventory.digest !== plan.inventoryHash ||
    !sameReadSet(inventory.readSet, plan.readSet) ||
    (snapshot.text === undefined ? null : hash(snapshot.text)) !== plan.learningStore.beforeHash
  )
    throw new Error("migration changed; re-preview");
  authorizedPlans.set(plan, expected);
  return plan;
}

export async function applyRulesMigration(plan: MigrationPlan): Promise<MigrationPlan> {
  const storePath = trustedStores.get(plan);
  const authorized = authorizedPlans.get(plan);
  if (!storePath || authorized !== planDigest(plan)) throw new Error("unconfirmed migration plan");
  validateMigrationManifest(plan, storePath);
  return executeRulesMigration(plan, new LearningStore(storePath), true);
}

export async function inspectRulesMigrationReceipt(
  repo: string,
  learningStore: LearningStore | string | undefined,
): Promise<MigrationReceipt> {
  if (learningStore === undefined) throw new Error("trusted learning store required");
  const root = await canonicalRoot(repo);
  const store = await canonicalStore(learningStore, root);
  const manifest = join(root, RULES_MIGRATE_MANIFEST);
  await rejectPathSymlink(manifest);
  const node = await lstat(manifest).catch((error) => {
    if (isCode(error, "ENOENT")) return undefined;
    throw error;
  });
  if (!node) return { status: "absent" };
  if (!node.isFile()) throw new Error("invalid migration manifest");
  const handle = await open(manifest, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  let text: string;
  try {
    if (!(await handle.stat()).isFile()) throw new Error("invalid migration manifest");
    text = await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }
  const plan = parseMigrationManifest(text, store.path);
  if (plan.repoRoot !== root) throw new Error("untrusted migration repository");
  return { status: plan.status, plan };
}

export async function recoverRulesMigration(
  repo: string,
  learningStore: LearningStore | string | undefined,
): Promise<MigrationPlan> {
  if (learningStore === undefined) throw new Error("trusted learning store required");
  const root = await canonicalRoot(repo);
  const store = await canonicalStore(learningStore, root);
  const manifest = join(root, RULES_MIGRATE_MANIFEST);
  await rejectPathSymlink(manifest);
  return withFilesystemLock(manifest, async () => {
    const text = await readFile(manifest, "utf8");
    const plan = parseMigrationManifest(text, store.path);
    if (plan.repoRoot !== root) throw new Error("untrusted migration repository");
    if (plan.status === "complete") return plan;
    return withMutationLock(store.path, async (locked) => executeLocked(plan, store, manifest, locked));
  });
}

export function parseMigrationManifest(text: string, learningStore?: LearningStore | string): MigrationPlan {
  const value: unknown = JSON.parse(text);
  validateMigrationManifest(
    value,
    learningStore instanceof LearningStore ? learningStore.path : learningStore,
  );
  return value as MigrationPlan;
}
export function validateMigrationManifest(value: unknown, trustedStore?: string): void {
  const digest = /^[a-f0-9]{64}$/;
  if (
    !record(value) ||
    !exactKeys(value, [
      "version",
      "repoRoot",
      "scope",
      "status",
      "readSet",
      "inventoryHash",
      "learningStore",
      "configs",
      "diagnostics",
    ]) ||
    value.version !== 1 ||
    typeof value.repoRoot !== "string" ||
    !canonicalExisting(value.repoRoot) ||
    typeof value.scope !== "string" ||
    !normalizedRelative(value.scope) ||
    typeof value.status !== "string" ||
    !["pending", "complete"].includes(value.status) ||
    !validDigest(value.inventoryHash, digest) ||
    !Array.isArray(value.readSet) ||
    !Array.isArray(value.configs) ||
    !Array.isArray(value.diagnostics) ||
    value.diagnostics.some((item) => typeof item !== "string") ||
    !record(value.learningStore)
  )
    throw new Error("invalid migration manifest");
  const root = value.repoRoot;
  const scope = resolve(root, value.scope);
  if (trustedStore !== undefined && resolve(trustedStore) !== value.learningStore.path)
    throw new Error("unauthorized learning store");
  if (
    !exactKeys(value.learningStore, ["path", "beforeHash", "afterHash", "afterText"]) ||
    typeof value.learningStore.path !== "string" ||
    !absolute(value.learningStore.path) ||
    !safePath(value.learningStore.path) ||
    !validHash(value.learningStore.beforeHash, digest) ||
    !validHash(value.learningStore.afterHash, digest) ||
    (value.learningStore.afterText !== null &&
      (typeof value.learningStore.afterText !== "string" ||
        hash(value.learningStore.afterText) !== value.learningStore.afterHash)) ||
    (value.learningStore.afterText === null && value.learningStore.afterHash !== null)
  )
    throw new Error("invalid migration manifest");
  if (value.learningStore.afterText !== null) validateLearningText(value.learningStore.afterText);
  const paths = new Set<string>();
  const readHashes = new Map<string, Hash>();
  for (const entry of value.readSet) {
    if (
      !record(entry) ||
      !exactKeys(entry, ["path", "hash"]) ||
      typeof entry.path !== "string" ||
      !normalizedRelative(entry.path) ||
      !validHash(entry.hash, digest) ||
      paths.has(entry.path)
    )
      throw new Error("invalid migration manifest");
    paths.add(entry.path);
    readHashes.set(entry.path, entry.hash);
  }
  const destinations = new Set<string>();
  const sources = new Set<string>();
  for (const config of value.configs) {
    if (
      !record(config) ||
      !exactKeys(config, [
        "source",
        "sourceHash",
        "destination",
        "beforeHash",
        "afterHash",
        "afterText",
        "completed",
      ]) ||
      typeof config.source !== "string" ||
      typeof config.destination !== "string" ||
      !absolute(config.source) ||
      !absolute(config.destination) ||
      !safePath(config.source) ||
      !safePath(config.destination) ||
      ![".coderabbit.yaml", ".coderabbit.yml"].includes(config.source.split("/").at(-1) ?? "") ||
      dirname(config.destination) !== dirname(config.source) ||
      config.destination !== join(dirname(config.source), ".revu.yaml") ||
      !inside(root, config.source) ||
      !inside(root, config.destination) ||
      !inside(scope, config.source) ||
      !inside(scope, config.destination) ||
      !validDigest(config.sourceHash, digest) ||
      config.beforeHash !== null ||
      !validDigest(config.afterHash, digest) ||
      typeof config.afterText !== "string" ||
      hash(config.afterText) !== config.afterHash ||
      typeof config.completed !== "boolean" ||
      destinations.has(config.destination) ||
      sources.has(config.source) ||
      readHashes.get(relative(root, config.source)) !== config.sourceHash ||
      readHashes.get(relative(root, config.destination)) !== config.beforeHash
    )
      throw new Error("invalid migration manifest");
    destinations.add(config.destination);
    sources.add(config.source);
  }
  if (value.status === "complete" && value.configs.some((config) => !config.completed))
    throw new Error("invalid migration manifest");
}
async function executeRulesMigration(plan: MigrationPlan, store: LearningStore, replaceComplete: boolean) {
  const manifest = join(plan.repoRoot, RULES_MIGRATE_MANIFEST);
  await rejectPathSymlink(manifest);
  return withFilesystemLock(manifest, async () => {
    const prior = await readFile(manifest, "utf8").catch((error) => {
      if (isCode(error, "ENOENT")) return undefined;
      throw error;
    });
    if (prior !== undefined) {
      const receipt = parseMigrationManifest(prior, store.path);
      if (receipt.repoRoot !== plan.repoRoot) throw new Error("untrusted migration repository");
      if (receipt.status === "pending") throw new Error("migration recovery required");
      if (!replaceComplete) return receipt;
      return withMutationLock(store.path, async (locked) => {
        await assertFreshExecutionInputs(plan);
        await writeManifest(manifest, plan);
        await __rulesMigrateTestHooks.afterManifest?.();
        return executeLocked(plan, store, manifest, locked);
      });
    }
    return withMutationLock(store.path, async (locked) => {
      await assertFreshExecutionInputs(plan);
      await writeManifest(manifest, plan);
      await __rulesMigrateTestHooks.afterManifest?.();
      return executeLocked(plan, store, manifest, locked);
    });
  });
}

async function executeLocked(
  plan: MigrationPlan,
  store: LearningStore,
  manifest: string,
  locked: import("../memory/learnings.ts").LearningMutationLock,
): Promise<MigrationPlan> {
  validateMigrationManifest(plan, store.path);
  await assertManifestAuthority(plan);
  await assertExecutionInputs(plan);
  const learning = await readStrictLearningSnapshot(store.path);
  const currentHash = learning.text === undefined ? null : hash(learning.text);
  const before = plan.learningStore.beforeHash;
  const after = plan.learningStore.afterHash;
  if (currentHash !== before && currentHash !== after) throw new Error("migration conflict: learning store");
  const states = await Promise.all(plan.configs.map((config) => destinationState(config)));
  if (currentHash === before && before !== after && states.some((state) => state === "output"))
    throw new Error("migration conflict: partial publication");
  for (const [index, state] of states.entries()) {
    const config = plan.configs[index];
    if (!config) throw new Error("invalid migration manifest");
    if (state === "conflict") throw new Error("migration conflict: destination");
    if (config.completed && state !== "output") throw new Error("migration conflict: completed destination");
    if (!config.completed && state === "output") {
      await syncPublished(config);
      config.completed = true;
      await writeManifest(manifest, plan);
    }
  }
  if (currentHash === before && before !== after) {
    if (plan.learningStore.afterText === null) throw new Error("invalid migration manifest");
    const result = await store.replaceTextIfUnchangedLocked(
      locked,
      learning.text,
      plan.learningStore.afterText,
    );
    if (result === "conflict") throw new Error("migration conflict: learning store");
    await __rulesMigrateTestHooks.afterLearningWrite?.();
  }
  for (const config of plan.configs.sort((a, b) => a.destination.localeCompare(b.destination))) {
    if (config.completed) continue;
    await assertExecutionInputs(plan);
    await withFilesystemLock(config.destination, async () => publishConfig(plan, config));
    config.completed = true;
    await __rulesMigrateTestHooks.beforeProgressWrite?.();
    await writeManifest(manifest, plan);
    await __rulesMigrateTestHooks.afterConfigs?.();
  }
  const finalLearning = (await readStrictLearningSnapshot(store.path)).text;
  if ((finalLearning === undefined ? null : finalLearning) !== plan.learningStore.afterText)
    throw new Error("migration conflict: learning store");
  for (const config of plan.configs)
    if ((await destinationState(config)) !== "output") throw new Error("migration conflict: destination");
  await __rulesMigrateTestHooks.beforeComplete?.();
  plan.status = "complete";
  await writeManifest(manifest, plan);
  return plan;
}

async function assertExecutionInputs(plan: MigrationPlan): Promise<void> {
  const inventory = await inventoryRepo(plan.repoRoot);
  const normalized = normalizeInventoryTransitions(inventory, plan);
  if (normalized.digest !== plan.inventoryHash || !sameReadSet(normalized.readSet, plan.readSet))
    throw new Error("migration conflict: inputs changed");
}

async function assertFreshExecutionInputs(plan: MigrationPlan): Promise<void> {
  await assertManifestAuthority(plan);
  await assertExecutionInputs(plan);
  const learning = await readStrictLearningSnapshot(plan.learningStore.path);
  if ((learning.text === undefined ? null : hash(learning.text)) !== plan.learningStore.beforeHash)
    throw new Error("migration changed; re-preview");
  for (const config of plan.configs)
    if ((await destinationState(config)) !== "absent") throw new Error("migration changed; re-preview");
}

async function assertManifestAuthority(plan: MigrationPlan): Promise<void> {
  const inventory = await inventoryRepo(plan.repoRoot);
  const normalized = normalizeInventoryTransitions(inventory, plan);
  if (normalized.digest !== plan.inventoryHash || !sameReadSet(normalized.readSet, plan.readSet))
    throw new Error("migration conflict: inputs changed");
  const expectedConfigs = (
    await migrationCandidates(normalized, await canonicalScope(plan.repoRoot, plan.scope))
  )
    .flatMap((config) => planConfig(config))
    .sort((a, b) => a.destination.localeCompare(b.destination));
  const authoritative = new Map(expectedConfigs.map((config) => [config.destination, config]));
  const accepted = new Set<string>();
  for (const config of plan.configs) {
    const expected = authoritative.get(config.destination);
    if (
      !expected ||
      accepted.has(config.destination) ||
      expected.source !== config.source ||
      expected.sourceHash !== config.sourceHash ||
      expected.afterHash !== config.afterHash ||
      expected.afterText !== config.afterText
    )
      throw new Error("migration conflict: config authority");
    accepted.add(config.destination);
  }
  const snapshot = await readStrictLearningSnapshot(plan.learningStore.path);
  if ((snapshot.text === undefined ? null : hash(snapshot.text)) !== plan.learningStore.beforeHash) return;
  if (plan.learningStore.beforeHash === plan.learningStore.afterHash) return;
  if (snapshot.text === undefined || plan.learningStore.afterText === null)
    throw new Error("invalid migration manifest");
  const expected = await rewriteLearnings(
    snapshot.text,
    snapshot.learnings,
    normalized,
    plan.configs,
    await canonicalScope(plan.repoRoot, plan.scope),
    [],
  );
  if (expected !== plan.learningStore.afterText) throw new Error("migration conflict: learning authority");
}

function normalizeInventoryTransitions(inventory: Inventory, plan: MigrationPlan): Inventory {
  const transitions = new Map<string, Hash>();
  for (const config of plan.configs)
    transitions.set(relative(plan.repoRoot, config.destination), config.beforeHash);
  transitions.set(relative(plan.repoRoot, plan.learningStore.path), plan.learningStore.beforeHash);
  const readSet = inventory.readSet.map((entry) => {
    const transition = transitions.get(entry.path);
    return { ...entry, hash: transition === undefined ? entry.hash : transition };
  });
  const destinations = new Set(plan.configs.map((config) => config.destination));
  const configs = inventory.configs.map((config) => {
    if (destinations.has(config.path)) {
      const { error: _error, ...absent } = config;
      return {
        ...absent,
        present: false,
        readable: false,
        text: undefined,
        entries: [],
        revuPresent: false,
      };
    }
    return destinations.has(join(config.dir, ".revu.yaml")) && config.kind === "coderabbit"
      ? { ...config, revuPresent: false }
      : config;
  });
  const topology = configs
    .map((config) => ({
      path: relative(inventory.root, config.path),
      present: config.present,
      readable: config.readable,
      error: config.error ?? null,
      revuPresent: config.revuPresent,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return {
    ...inventory,
    configs,
    readSet,
    digest: hash(JSON.stringify({ readSet, topology, boundaries: inventory.boundaries })),
  };
}

async function destinationState(config: MigrationConfig): Promise<"absent" | "output" | "conflict"> {
  const node = await lstat(config.destination).catch((error) => {
    if (isCode(error, "ENOENT")) return undefined;
    throw error;
  });
  if (!node) return "absent";
  if (node.isSymbolicLink() || !node.isFile()) return "conflict";
  return (await regularHash(config.destination)) === config.afterHash ? "output" : "conflict";
}

async function publishConfig(plan: MigrationPlan, config: MigrationConfig): Promise<void> {
  await __rulesMigrateTestHooks.beforePublish?.();
  await assertManifestAuthority(plan);
  await assertExecutionInputs(plan);
  await rejectPathSymlink(config.destination);
  const state = await destinationState(config);
  if (state === "output") {
    await syncPublished(config);
    return;
  }
  if (state === "conflict") throw new Error("migration conflict: destination");
  const dir = dirname(config.destination);
  const temp = join(dir, `.revu-migrate-${process.pid}.${randomUUID()}.tmp`);
  let owned = false;
  try {
    const file = await open(temp, "wx", 0o600);
    owned = true;
    try {
      await file.writeFile(config.afterText, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await __rulesMigrateTestHooks.beforeLink?.();
      await link(temp, config.destination);
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      if ((await destinationState(config)) !== "output") throw new Error("migration conflict: destination");
    }
    await syncPublished(config);
    await __rulesMigrateTestHooks.afterLink?.();
  } finally {
    if (owned) await rm(temp, { force: true }).catch(() => {});
  }
}

async function writeManifest(path: string, plan: MigrationPlan): Promise<void> {
  await rejectPathSymlink(path);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await atomicWriteText(path, `${JSON.stringify(plan)}\n`);
}

async function regularHash(path: string): Promise<Hash> {
  const node = await lstat(path).catch((error) => {
    if (isCode(error, "ENOENT")) return undefined;
    throw error;
  });
  return node?.isFile() && !node.isSymbolicLink() ? hash(await readFile(path, "utf8")) : null;
}

async function syncPublished(config: MigrationConfig): Promise<void> {
  await syncPath(config.destination);
  await __rulesMigrateTestHooks.afterOutputFileSync?.();
  await __rulesMigrateTestHooks.beforeDirectorySync?.();
  await syncPath(dirname(config.destination));
  await __rulesMigrateTestHooks.afterOutputDurability?.();
}

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

interface ConfigNode {
  path: string;
  dir: string;
  kind: "coderabbit" | "revu";
  present: boolean;
  readable: boolean;
  text: string | undefined;
  entries: readonly { path: string; instructions: string }[];
  error?: string;
  revuPresent: boolean;
}
interface Inventory {
  root: string;
  configs: ConfigNode[];
  tracked: string[];
  boundaries: string[];
  readSet: ReadSetEntry[];
  digest: string;
}
const CONFIG_NAMES = [".revu.yaml", ".revu.yml", ".coderabbit.yaml", ".coderabbit.yml"] as const;

async function inventoryRepo(root: string): Promise<Inventory> {
  const configs: ConfigNode[] = [];
  const dirs: string[] = [];
  const boundaries: string[] = [];
  async function inspect(dir: string, name: (typeof CONFIG_NAMES)[number]): Promise<ConfigNode> {
    const path = join(dir, name);
    const kind = name.startsWith(".revu") ? "revu" : "coderabbit";
    const stat = await lstat(path).catch(() => undefined);
    if (!stat)
      return {
        path,
        dir,
        kind,
        present: false,
        readable: false,
        text: undefined,
        entries: [],
        revuPresent: false,
      };
    if (stat.isSymbolicLink() || !stat.isFile())
      return {
        path,
        dir,
        kind,
        present: true,
        readable: false,
        text: undefined,
        entries: [],
        error: "unreadable",
        revuPresent: kind === "revu",
      };
    const text = await readFile(path, "utf8").catch(() => undefined);
    if (text === undefined)
      return {
        path,
        dir,
        kind,
        present: true,
        readable: false,
        text,
        entries: [],
        error: "unreadable",
        revuPresent: kind === "revu",
      };
    if (kind === "revu")
      return { path, dir, kind, present: true, readable: true, text, entries: [], revuPresent: true };
    try {
      return {
        path,
        dir,
        kind,
        present: true,
        readable: true,
        text,
        entries: parseCoderabbitConfig(path, text, "coderabbit").entries,
        revuPresent: false,
      };
    } catch {
      return {
        path,
        dir,
        kind,
        present: true,
        readable: true,
        text,
        entries: [],
        error: "malformed",
        revuPresent: false,
      };
    }
  }
  async function walk(dir: string): Promise<void> {
    dirs.push(dir);
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name);
      const node = await lstat(path);
      if (name === ".git" || name === ".revu" || node.isSymbolicLink()) continue;
      if (node.isDirectory()) {
        const boundary = await lstat(join(path, ".git")).catch(() => undefined);
        boundaries.push(
          `${relative(root, join(path, ".git"))}:${boundary?.isDirectory() ? "directory" : boundary?.isSymbolicLink() ? "symlink" : boundary?.isFile() ? "file" : "absent"}`,
        );
        if (boundary) continue;
        await walk(path);
      }
    }
  }
  await walk(root);
  for (const dir of dirs.sort()) for (const name of CONFIG_NAMES) configs.push(await inspect(dir, name));
  const hashes = new Map<string, Hash>();
  for (const config of configs)
    hashes.set(relative(root, config.path), config.text === undefined ? null : hash(config.text));
  const tracked = await trackedFiles(root);
  for (const file of tracked) hashes.set(file, await hashFile(join(root, file)));
  for (const config of configs.filter((config) => config.kind === "coderabbit"))
    config.revuPresent = configs.some(
      (other) => other.dir === config.dir && other.kind === "revu" && other.present,
    );
  const readSet = [...hashes]
    .map(([path, hash]) => ({ path, hash }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const topology = configs
    .map((config) => ({
      path: relative(root, config.path),
      present: config.present,
      readable: config.readable,
      error: config.error ?? null,
      revuPresent: config.revuPresent,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return {
    root,
    configs,
    tracked,
    readSet,
    boundaries: boundaries.sort(),
    digest: hash(JSON.stringify({ readSet, topology, boundaries: boundaries.sort() })),
  };
}

async function migrationCandidates(inventory: Inventory, scope: string): Promise<ConfigNode[]> {
  const dirs = [...new Set(inventory.configs.map((config) => config.dir))];
  const candidates = await Promise.all(
    dirs.map(async (dir) => {
      const config = await selectedConfig(inventory, join(relative(inventory.root, dir), ".revu-migrate"));
      return config?.dir === dir ? config : undefined;
    }),
  );
  return candidates.filter(
    (config): config is ConfigNode =>
      !!config &&
      config.kind === "coderabbit" &&
      config.present &&
      config.readable &&
      !config.error &&
      inside(scope, config.dir),
  );
}

async function selectedConfig(inventory: Inventory, file: string): Promise<ConfigNode | undefined> {
  const config = await resolveRepoConfig(file, async (path) => {
    const item = inventory.configs.find((candidate) => candidate.path === join(inventory.root, path));
    return item?.present ? (item.text ?? "") : undefined;
  });
  return config
    ? inventory.configs.find((item) => item.path === join(inventory.root, config.path))
    : undefined;
}
function planConfig(config: ConfigNode): MigrationConfig[] {
  if (!config.text || config.error) return [];
  const doc = YAML.parseDocument(config.text);
  if (doc.errors.length || !YAML.isMap(doc.contents)) return [];
  doc.set("$schema", RULES_MIGRATE_SCHEMA);
  doc.set("revu", doc.createNode({}));
  const afterText = String(doc);
  return [
    {
      source: config.path,
      sourceHash: hash(config.text),
      destination: join(config.dir, ".revu.yaml"),
      beforeHash: null,
      afterHash: hash(afterText),
      afterText,
      completed: false,
    },
  ];
}
async function rewriteLearnings(
  text: string,
  learnings: readonly { id: string; rule_id?: string; aliases?: string[]; pattern: string }[],
  inventory: Inventory,
  configs: readonly MigrationConfig[],
  scope: string,
  diagnostics: string[],
): Promise<string> {
  const doc = YAML.parseDocument(text);
  if (!YAML.isSeq(doc.contents)) throw new Error("invalid learning snapshot");
  const accepted = new Set(configs.map((config) => config.source));
  const candidates = inventory.configs.filter((config) => config.kind === "coderabbit" && config.present);
  const actual = await Promise.all(
    inventory.tracked.map(async (file) => ({ file, actual: await trackedFile(inventory.root, file) })),
  );

  for (const [index, learning] of learnings.entries()) {
    if (!learning.rule_id?.startsWith("coderabbit:")) continue;
    const oldId = learning.rule_id;
    const fail = (reason: string) => diagnostics.push(`${learning.id}: ${reason} for ${oldId}`);
    if (literalPattern(learning.pattern)) {
      if (!actual.some(({ file, actual }) => actual && file === learning.pattern)) {
        fail("no witness");
        continue;
      }
      const source = await selectedConfig(inventory, learning.pattern);
      if (source?.kind !== "coderabbit") {
        fail("resolver mismatch");
        continue;
      }
      if (!inside(scope, source.dir)) {
        fail("out-of-scope");
        continue;
      }
      if (!accepted.has(source.path)) {
        fail("declined source");
        continue;
      }
      if (source.error) {
        fail("malformed/unreadable");
        continue;
      }
      const entries = source.entries.filter(
        (entry) => ruleId("coderabbit", entry.path, entry.instructions) === oldId,
      );
      const entry = entries[0];
      if (entries.length !== 1 || !entry) {
        fail("shadowed/duplicate");
        continue;
      }
      if (!ruleMatches(inventory.root, source, entry.path, learning.pattern)) {
        fail("resolver mismatch");
        continue;
      }
      rewriteLearningNode(doc, index, learning, oldId, entry);
      continue;
    }
    const occurrences = candidates.flatMap((config) =>
      config.entries
        .filter((entry) => ruleId("coderabbit", entry.path, entry.instructions) === oldId)
        .map((entry) => ({ config, entry })),
    );
    if (occurrences.some((item) => !inside(scope, item.config.dir))) {
      fail("out-of-scope");
      continue;
    }
    const acceptedOccurrence = occurrences.find((item) => accepted.has(item.config.path));
    if (!acceptedOccurrence) {
      fail(occurrences.length ? "declined source" : "no witness");
      continue;
    }
    const { config: source, entry } = acceptedOccurrence;
    if (candidates.some((config) => config.error)) {
      fail("malformed/unreadable");
      continue;
    }
    if (
      occurrences.length !== 1 ||
      source.entries.filter(
        (candidate) => ruleId("coderabbit", candidate.path, candidate.instructions) === oldId,
      ).length !== 1
    ) {
      fail("shadowed/duplicate");
      continue;
    }
    const matching = actual
      .filter(
        ({ file, actual }) =>
          actual &&
          matchesLearning(file, learning.pattern) &&
          ruleMatches(inventory.root, source, entry.path, file),
      )
      .map(({ file }) => file);
    const selected: string[] = [];
    for (const file of matching) if (await selectsSource(inventory, file, source.path)) selected.push(file);
    if (matching.length > 0 && selected.length === 0) {
      fail("resolver mismatch");
      continue;
    }
    if (!boundedPattern(learning.pattern, source.dir, inventory.root)) {
      fail("unsafe pattern");
      continue;
    }
    if (selected.length === 0) {
      fail("no witness");
      continue;
    }
    rewriteLearningNode(doc, index, learning, oldId, entry);
  }
  return String(doc);
}

function rewriteLearningNode(
  doc: YAML.Document,
  index: number,
  learning: { aliases?: string[] },
  oldId: string,
  entry: { path: string; instructions: string },
) {
  const newId = ruleId("yaml", entry.path, entry.instructions);
  const node = (doc.contents as YAML.YAMLSeq).items[index];
  if (!YAML.isMap(node)) throw new Error("invalid learning snapshot");
  node.set(doc.createNode("rule_id") as never, doc.createNode(newId) as never);
  const aliases = [...new Set([...(learning.aliases ?? []), oldId])].filter((value) => value !== newId);
  if (aliases.length) node.set(doc.createNode("aliases") as never, doc.createNode(aliases) as never);
  else node.delete("aliases");
}
async function selectsSource(inventory: Inventory, file: string, source: string) {
  return (await selectedConfig(inventory, file))?.path === source;
}
function ruleMatches(root: string, source: ConfigNode, pattern: string, file: string) {
  return picomatch.isMatch(relative(source.dir, join(root, file)), pattern, { dot: true });
}
function matchesLearning(file: string, pattern: string) {
  return picomatch.isMatch(file, pattern, { dot: true });
}
function literalPattern(pattern: string) {
  return !/[*!?[{]/.test(pattern);
}
function boundedPattern(pattern: string, dir: string, root: string) {
  if (pattern.startsWith("!") || pattern.startsWith("/") || pattern.split("/").includes("..")) return false;
  const firstGlob = pattern.search(/[*!?[{]/);
  if (firstGlob <= 0) return false;
  const prefix = pattern.slice(0, firstGlob).replace(/[^/]*$/, "");
  const sourcePrefix = relative(root, dir);
  return sourcePrefix === "" || prefix === sourcePrefix || prefix.startsWith(`${sourcePrefix}/`);
}
async function trackedFile(root: string, file: string) {
  const path = resolve(root, file);
  return inside(root, path) && (await lstat(path).catch(() => undefined))?.isFile() === true;
}
function makePlan(
  root: string,
  scope: string,
  store: string,
  inventory: Inventory,
  configs: MigrationConfig[],
  before: string | undefined,
  after: string | undefined,
  diagnostics: string[],
): MigrationPlan {
  if (after !== undefined) validateLearningText(after);
  return {
    version: 1,
    repoRoot: root,
    scope: relative(root, scope) || ".",
    status: "pending",
    readSet: inventory.readSet,
    inventoryHash: inventory.digest,
    learningStore: {
      path: store,
      beforeHash: before === undefined ? null : hash(before),
      afterHash: after === undefined ? null : hash(after),
      afterText: after ?? null,
    },
    configs,
    diagnostics: [...new Set(diagnostics)].sort(),
  };
}
async function trackedFiles(root: string): Promise<string[]> {
  const process = Bun.spawn(["git", "-C", root, "ls-files", "-z"], {
    env: sanitizedChildEnv(),
    stdout: "pipe",
    stderr: "ignore",
  });
  const [out, code] = await Promise.all([new Response(process.stdout).text(), process.exited]);
  if (code !== 0) throw new Error("unable to inventory tracked files");
  return out
    .split("\0")
    .filter(Boolean)
    .filter((file) => !file.split("/").includes("..") && !migrationArtifact(file));
}

function migrationArtifact(path: string) {
  return path === ".revu" || path.startsWith(".revu/") || /^\.revu-migrate-.*\.tmp$/.test(basename(path));
}
async function canonicalRoot(path: string) {
  const root = await realpath(resolve(path));
  if (!(await present(join(root, ".git")))) throw new Error("repository root required");
  return root;
}
async function canonicalScope(root: string, dir?: string) {
  const requested = resolve(root, dir ?? ".");
  if (!inside(root, requested)) throw new Error("scope escapes repository");
  for (let current = requested; current !== root; current = dirname(current))
    if ((await lstat(current)).isSymbolicLink()) throw new Error("scope must not be a symlink");
  const scope = await realpath(requested);
  if (!inside(root, scope)) throw new Error("scope escapes repository");
  return scope;
}
async function canonicalStore(value: RulesMigrateOptions["learningStore"], root: string) {
  const path = typeof value === "string" ? value : (value?.path ?? join(root, ".revu", "learnings.yaml"));
  const requested = resolve(path);
  await mkdir(dirname(requested), { recursive: true, mode: 0o700 });
  const canonical = join(await realpath(dirname(requested)), basename(requested));
  await rejectPathSymlink(canonical);
  return new LearningStore(canonical);
}
async function hashFile(path: string): Promise<Hash> {
  return readFile(path, "utf8")
    .then(hash)
    .catch(() => null);
}
async function present(path: string) {
  return (await lstat(path).catch(() => undefined)) !== undefined;
}
function hash(text: string) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function planDigest(plan: MigrationPlan) {
  return hash(JSON.stringify(plan));
}
function validHash(value: unknown, digest: RegExp): value is Hash {
  return value === null || validDigest(value, digest);
}
function validDigest(value: unknown, digest: RegExp): value is string {
  return typeof value === "string" && digest.test(value);
}
function record(value: unknown): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}
function exactKeys(value: object, keys: readonly string[]) {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}
function normalizedRelative(path: string) {
  return (
    path === "." ||
    (!!path && !path.startsWith("/") && !path.split("/").includes("..") && resolve("/", path) === `/${path}`)
  );
}
function absolute(path: string) {
  return resolve(path) === path;
}
function safePath(path: string) {
  try {
    for (let current = path; current !== dirname(current); current = dirname(current)) {
      try {
        if (lstatSync(current).isSymbolicLink()) return false;
      } catch {}
    }
    return true;
  } catch {
    return false;
  }
}
function canonicalExisting(path: string) {
  try {
    return absolute(path) && safePath(path) && realpathSync(path) === path;
  } catch {
    return false;
  }
}
function sameReadSet(a: readonly ReadSetEntry[], b: readonly ReadSetEntry[]) {
  return JSON.stringify(a) === JSON.stringify(b);
}
function validateLearningText(text: string) {
  try {
    parseStrictLearningText(text);
  } catch {
    throw new Error("invalid migration manifest");
  }
}
async function rejectPathSymlink(path: string) {
  for (let current = path; current !== dirname(current); current = dirname(current)) {
    const node = await lstat(current).catch(() => undefined);
    if (node?.isSymbolicLink()) throw new Error("learning path must not be a symlink");
  }
}
function inside(root: string, path: string) {
  const value = relative(root, resolve(path));
  return value === "" || (!value.startsWith("..") && !value.startsWith("/"));
}
function diff(before: string | null, after: string | null, path: string) {
  const left = lines(before);
  const right = lines(after);
  const output = [`--- ${path}`, `+++ ${path}`];
  if (left.length * right.length > LCS_CELL_BUDGET)
    return output
      .concat(
        left.map((line) => `-${line}`),
        right.map((line) => `+${line}`),
      )
      .join("\n");
  const lengths = Array.from({ length: left.length + 1 }, () => Array<number>(right.length + 1).fill(0));
  for (let i = left.length - 1; i >= 0; i--) {
    const row = lengths[i];
    const next = lengths[i + 1];
    if (!row || !next) throw new Error("invalid diff");
    for (let j = right.length - 1; j >= 0; j--)
      row[j] = left[i] === right[j] ? (next[j + 1] ?? 0) + 1 : Math.max(next[j] ?? 0, row[j + 1] ?? 0);
  }
  const at = (i: number, j: number) => lengths[i]?.[j] ?? 0;
  for (let i = 0, j = 0; i < left.length || j < right.length; ) {
    if (left[i] === right[j]) {
      output.push(` ${left[i]}`);
      i++;
      j++;
    } else if (j < right.length && (i === left.length || at(i, j + 1) >= at(i + 1, j))) {
      output.push(`+${right[j]}`);
      j++;
    } else {
      output.push(`-${left[i]}`);
      i++;
    }
  }
  return output.join("\n");
}

function lines(text: string | null) {
  const values = (text ?? "").split("\n");
  if (values.at(-1) === "") values.pop();
  return values;
}
function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
