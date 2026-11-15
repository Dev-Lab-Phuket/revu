import { homedir } from "node:os";
import { resolve } from "node:path";
import picomatch from "picomatch";
import type { Config } from "../config.ts";
import { modelForReviewer } from "../model-overrides.ts";
import { SubscriptionCoordinator, SubscriptionLimitError } from "../state/subscription.ts";
import type { EffectiveProfile, ModelStats } from "../types.ts";
import type { CodexLockOptions } from "./codex-auth-lock.ts";
import type { CodexEndpoint } from "./codex-capabilities.ts";
import {
  type CodexCredentialPolicy,
  CodexCredentialStore,
  assertCodexOwnerLocal,
} from "./codex-credentials.ts";

export type CodexExecutionContext = CodexCredentialPolicy["context"];
/** Construct the shared admission service from host-trusted endpoint configuration.
 * Backend origin is fixed by Codex policy, not configurable per endpoint alias. */
export function codexCoordinator(
  endpoint: CodexEndpoint,
  config: Config,
  context: CodexExecutionContext,
  home = homedir(),
): SubscriptionCoordinator {
  const repositoryRoots = config.repos.map((repo) => repo.path);
  const authFile = resolveCodexAuthFile(endpoint, context, home, repositoryRoots);
  return new SubscriptionCoordinator(
    new CodexCredentialStore({ authFile, home, repositoryRoots, context }),
    endpoint.max_concurrency,
  );
}
/** Only routes the review may need; feedback/classifier routes are independent. */
export function subscriptionReviewModels(
  config: Config,
  models: ModelStats,
  profile: EffectiveProfile,
  overrides: Partial<ModelStats> = {},
): string[] {
  const required = profile.reviewers.map((reviewer) =>
    modelForReviewer(reviewer, models, profile, overrides),
  );
  if (
    profile.reviewers.includes("correctness") &&
    ((profile.review_tests ?? "cheap") === "cheap" || config.review.gate !== "off")
  )
    required.push(
      profile.correctness_model === "correctness_tests"
        ? modelForReviewer("correctness", models, profile, overrides)
        : (models.correctness_tests as string),
    );
  if (profile.verify || config.review.walkthrough) required.push(models.verifier as string);
  if (config.review.gate !== "off") required.push((models.gate ?? models.classifier) as string);
  return [...new Set(required.filter((model): model is string => !!model))];
}
/** Only model-free preflight may produce this retryable outcome. Runtime quota
 * failures must remain terminal so already-started work is never replayed. */
export class SubscriptionAdmissionDeferredError extends SubscriptionLimitError {}

export interface ReviewRouteAdmission {
  endpoints: NonNullable<Config["engine"]["direct"]>["endpoints"];
  models: ReadonlyArray<readonly [string, string]>;
  fallback?: Readonly<Record<string, string>>;
}
/** Model-free admission selects an explicit endpoint, never a default-model
 * route and never recursively. No conversations or tools are replayed. */
export async function admitReviewRoutes(
  direct: ReviewRouteAdmission,
  models: readonly string[],
  cooldownFor: (
    endpoint: CodexEndpoint,
  ) => Promise<import("../state/subscription.ts").SubscriptionCooldown | null>,
): Promise<{ routes: Map<string, string>; labels: string[] }> {
  const routes = new Map<string, string>();
  const labels: string[] = [];
  const checked = new Map<string, Awaited<ReturnType<typeof cooldownFor>>>();
  const cooldown = async (name: string, endpoint: CodexEndpoint) => {
    if (!checked.has(name)) checked.set(name, await cooldownFor(endpoint));
    return checked.get(name);
  };
  for (const model of new Set(models)) {
    const source = direct.models.find(([glob]) => picomatch.isMatch(model, glob))?.[1];
    if (!source) throw new Error("review model has no direct endpoint mapping");
    const endpoint = direct.endpoints[source];
    if (!endpoint) throw new Error("review endpoint unavailable");
    let target = source;
    if (endpoint.transport === "openai-codex") {
      const limit = await cooldown(source, endpoint);
      if (limit) {
        target = direct.fallback?.[source] ?? source;
        if (limit.classification !== "known" || target === source)
          throw new SubscriptionAdmissionDeferredError(limit);
        const selected = direct.endpoints[target];
        if (!selected || direct.fallback?.[target]) throw new Error("invalid one-hop fallback");
        if (selected.transport === "openai-codex") {
          const targetLimit = await cooldown(target, selected);
          if (targetLimit) throw new SubscriptionAdmissionDeferredError(targetLimit);
        }
        labels.push(
          `explicit fallback: ${model}: ${source} → ${target} (pre-existing subscription exhaustion; target billing applies)`,
        );
      }
    }
    routes.set(model, target);
  }
  return { routes, labels };
}

export async function preflightCodexModels(
  config: Config,
  models: readonly string[],
  context: CodexExecutionContext,
  options: CodexLockOptions = {},
): Promise<void> {
  const direct = config.engine.direct;
  if (!direct) return;
  await admitReviewRoutes(
    { ...direct, models: Object.entries(direct.models) },
    models.filter((model) => Object.keys(direct.models).some((glob) => picomatch.isMatch(model, glob))),
    (endpoint) => codexCoordinator(endpoint, config, context).cooldown(Date.now(), options),
  );
}

export class CodexStoreSelectionError extends Error {}
export interface ConfiguredCodexStore {
  authFile: string;
  endpoints: string[];
  /** Resolution failed; callers must not access this path. */
  error?: Error;
}
/** Validate path policy without reading credentials or filesystem metadata.
 * The schema's historical default belongs to G1, not the locked production store.
 * Never silently redirect or migrate it: the owner must explicitly select a safe path.
 */
export function resolveCodexAuthFile(
  endpoint: CodexEndpoint,
  context: CodexExecutionContext,
  home = homedir(),
  repositoryRoots: readonly string[] = [],
): string {
  assertCodexOwnerLocal(context);
  const raw = endpoint.auth_file;
  if (!raw.startsWith("/") && !raw.startsWith("~/"))
    throw new CodexStoreSelectionError("Codex auth_file must be an absolute host-trusted path or ~/ path");
  const authFile = resolve(raw.startsWith("~/") ? resolve(home, raw.slice(2)) : raw);
  try {
    // Constructor checks only lexical policy; prepare/read remain the auth owner's job.
    return new CodexCredentialStore({ authFile, home, repositoryRoots, context }).path;
  } catch {
    throw new CodexStoreSelectionError(
      "Codex auth_file uses an unsafe or reserved path; explicitly configure a private host-owned store such as ~/.config/revu/auth-owner/openai-codex.json outside repositories and Codex/Pi locations; the unlocked G1 auth/ namespace is refused and never migrated",
    );
  }
}
/** Host configuration only. Inspect validated metadata, never credential contents.
 * Filter explicit selection before path resolution; enumeration retains refused endpoints.
 */
export function configuredCodexStores(
  config: Config,
  context: CodexExecutionContext,
  home = homedir(),
  selectedEndpoint?: string,
): ConfiguredCodexStore[] {
  assertCodexOwnerLocal(context);
  const stores = new Map<string, ConfiguredCodexStore>();
  const repositoryRoots = config.repos.map((repo) => repo.path);
  for (const [name, endpoint] of Object.entries(config.engine.direct?.endpoints ?? {})) {
    if (
      endpoint.transport !== "openai-codex" ||
      (selectedEndpoint !== undefined && selectedEndpoint !== name)
    )
      continue;
    let authFile = endpoint.auth_file;
    try {
      authFile = resolveCodexAuthFile(endpoint, context, home, repositoryRoots);
      const store = new CodexCredentialStore({ authFile, home, repositoryRoots, context });
      // Validate ancestors and credentials before using filesystem identity. The
      // permanent mutation coordinator survives logout and atomic replacement,
      // so missing credentials still coalesce case aliases on insensitive hosts.
      // Never fold lexical paths: case-sensitive stores must remain distinct.
      let key = `path:${authFile}`;
      if (store.prepare(false)) {
        const credentials = store.checkPrivateFile(authFile);
        const lock = store.checkPrivateFile(`${authFile}.lock`);
        const identity = lock ?? credentials;
        if (identity) key = `inode:${identity.dev}:${identity.ino}`;
      }
      const existing = stores.get(key);
      if (existing) existing.endpoints.push(name);
      else stores.set(key, { authFile, endpoints: [name] });
    } catch (error) {
      stores.set(`error:${name}`, {
        authFile,
        endpoints: [name],
        error: error instanceof Error ? error : new Error("Codex auth storage unavailable"),
      });
    }
  }
  return [...stores.values()];
}
export function selectCodexStore(
  stores: readonly ConfiguredCodexStore[],
  endpoint?: string,
): ConfiguredCodexStore | undefined {
  if (endpoint !== undefined) {
    const store = stores.find((entry) => entry.endpoints.includes(endpoint));
    if (!store)
      throw new CodexStoreSelectionError(
        "Unknown openai-codex endpoint; select a trusted configured --endpoint",
      );
    if (store.error) throw store.error;
    return store;
  }
  if (stores.length === 1 && stores[0]?.error) throw stores[0].error;
  if (stores.length > 1)
    throw new CodexStoreSelectionError(
      "Multiple Codex auth stores configured; select --endpoint for login/logout",
    );
  return stores[0];
}
