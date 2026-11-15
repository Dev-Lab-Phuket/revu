import type { Config } from "../config.ts";
import { deliverCommand } from "../feedback/command-delivery.ts";
import { recoverCommandDelivery } from "../feedback/command-executor.ts";
import type { CommandHostInput } from "../feedback/command-host.ts";
import { buildCommandHost } from "../feedback/command-host.ts";
import { addCommandEyes, removeCommandEyes } from "../feedback/command-reactions.ts";
import { GitHubAppAuth } from "../github-app.ts";
import { expandPath } from "../path.ts";
import { buildGithubVcsProvider } from "../providers.ts";
import type { PrCommandReceipt, StateDb } from "../state/db.ts";
import type { VcsProvider } from "../vcs/provider.ts";
import { acknowledgeWebhook } from "./acknowledgement.ts";
import { executeWebhook } from "./execution.ts";
import type { WebhookRepositoryIdentity } from "./intake.ts";
import { LIVE_PR_READ_TABLE, compositePhase, leaseOwnership, participatingWebhook } from "./lifecycle.ts";
import { type WebhookClock, startWebhookWorker } from "./worker.ts";

/** Active-mode composition only; receive-only never calls this factory. */
export function startWebhookService(input: {
  config: Config;
  state: StateDb;
  owner: string;
  repositories: readonly WebhookRepositoryIdentity[];
  mode: "ack-only" | "execute";
  deps?: CommandHostInput["deps"];
  shutdownDeadlineMs?: number;
  provider?: VcsProvider;
  now?: () => number;
  clock?: WebhookClock;
  onLeaseLost?: () => void;
  /** Fresh App resolution for S cleanup only; never repository execution policy. */
  resolveCleanupIdentity?: (repo: string) => Promise<{ expectedBotLogin: string }>;
}) {
  const provider = input.provider ?? buildGithubVcsProvider(input.config, { state: input.state });
  // Identities are resolved at startup, but configuration presence is live. Bind
  // by path so removing/reordering one repository cannot authorize its neighbour.
  const bindings = input.repositories.map((identity, index) => ({
    identity,
    path: identity.path ?? input.config.repos[index]?.path,
  }));
  const currentPolicy = (repo: string) => {
    const binding = bindings.find(({ identity }) => identity.repo.toLowerCase() === repo.toLowerCase());
    const configured = input.config.repos.find((repo) => repo.path === binding?.path);
    const identity = binding?.identity;
    if (!identity?.expectedBotLogin || !configured) return null;
    return { identity: { ...identity, expectedBotLogin: identity.expectedBotLogin }, configured };
  };
  const policy = (repo: string) => {
    const current = currentPolicy(repo);
    if (!current) throw new Error("Webhook repository configuration unavailable");
    return current;
  };
  const configuredRepos = () =>
    bindings.filter(({ identity }) => currentPolicy(identity.repo)).map(({ identity }) => identity.repo);
  const retireRemoved = () =>
    input.state.retireUnconfiguredWebhookRepositories({
      owner: input.owner,
      configuredRepos: configuredRepos(),
      now: new Date((input.now ?? Date.now)()).toISOString(),
    });
  const ownsConfigured = (repo: string, owns: () => boolean) =>
    leaseOwnership(() => {
      if (!owns()) return false;
      if (currentPolicy(repo)) return true;
      // Use the authoritative unconfigure transition to revoke C/W authority and
      // preserve retry/ambiguity evidence, even during asynchronous authentication.
      retireRemoved();
      return false;
    });
  const resolveCleanupIdentity =
    input.resolveCleanupIdentity ??
    (async (repo: string) => {
      if (input.config.github.auth !== "app" || !input.config.github.app_id)
        throw new Error("App authentication unavailable");
      // No persistent installation cache: removed repositories need fresh resolution.
      const auth = new GitHubAppAuth({
        appId: input.config.github.app_id,
        privateKeyPath: input.config.github.private_key_path,
      });
      input.state.setRepoInstallation(repo, await auth.resolveInstallation(repo));
      const app = await auth.appIdentity();
      if (!app.slug) throw new Error("App identity unavailable");
      return { expectedBotLogin: `${app.slug}[bot]` };
    });
  retireRemoved();
  return startWebhookWorker({
    state: input.state,
    get configuredRepos() {
      return configuredRepos();
    },
    owner: input.owner,
    leaseAcquired: true,
    ...(input.clock ? { clock: input.clock } : {}),
    ...(input.onLeaseLost ? { onLeaseLost: input.onLeaseLost } : {}),
    acknowledge: async (delivery, context) => {
      const { identity, configured } = policy(delivery.repo);
      const owns = ownsConfigured(delivery.repo, context.owns);
      await acknowledgeWebhook(
        {
          state: input.state,
          vcs: provider,
          maxCommandAgeHours: input.config.webhook.max_command_age_hours,
          expectedBotLogin: identity.expectedBotLogin,
          teachers: new Set(configured.teachers.map((login) => login.toLowerCase())),
          ...(input.now ? { now: input.now } : {}),
        },
        delivery,
        { ...context, owns },
      );
    },
    execute: async (delivery, context) => {
      const { identity, configured } = policy(delivery.repo);
      const owns = ownsConfigured(delivery.repo, context.owns);
      await executeWebhook(
        {
          mode: input.mode,
          state: input.state,
          host: {
            config: input.config,
            repo: configured,
            repoPath: expandPath(configured.path),
            provider,
            state: input.state,
            expectedBotLogin: identity.expectedBotLogin,
            ...(input.deps ? { deps: input.deps } : {}),
          },
          ...(input.now ? { now: input.now } : {}),
        },
        delivery,
        { ...context, owns },
      );
    },
    // All-PR delivery/stale-claim discovery is a shared-state contract, not a
    // delivery-history scan: receipts can originate from poll without a delivery.
    maintain: async (context) => {
      const now = (input.now ?? Date.now)();
      retireRemoved();
      for (const key of input.state.listCommandEyesWork(new Date(now).toISOString())) {
        if (!context.owns()) return;
        try {
          const withdrawn =
            input.state.getCommandWebhook(key)?.retirement_reason === "unconfigured" ||
            input.state.getPrCommand(key)?.retirement_reason === "unconfigured";
          const owns = withdrawn ? context.owns : ownsConfigured(key.repo, context.owns);
          let identity: { expectedBotLogin: string };
          if (withdrawn) {
            try {
              identity = await resolveCleanupIdentity(key.repo);
            } catch {
              if (context.owns())
                input.state.stickUnconfiguredEyes({
                  ...key,
                  owner: context.owner,
                  at: new Date(now).toISOString(),
                });
              continue;
            }
          } else identity = policy(key.repo).identity;
          const delivery = participatingWebhook(
            input.state.getCommandWebhook(key),
            input.state.getPrCommand(key),
          );
          const opts = {
            post: true,
            state: input.state,
            ref: { repo: key.repo, number: key.pr },
            vcs: provider,
            expectedBotLogin: identity.expectedBotLogin,
            now: input.now ?? Date.now,
          };
          if (withdrawn || (delivery && ["cancelled", "untrusted", "expired"].includes(delivery.status)))
            await removeCommandEyes(opts, key.comment_id, owns);
          else await addCommandEyes(opts, key.comment_id, owns);
        } catch {
          /* Durable independent effect intent remains due; never gate execution. */
        }
      }
      for (const ref of input.state.listCommandMaintenancePrs({
        at: new Date(now).toISOString(),
        staleBefore: new Date(now - 10 * 60_000).toISOString(),
      })) {
        if (!context.owns()) return;
        try {
          const { identity, configured } = policy(ref.repo);
          const owns = ownsConfigured(ref.repo, context.owns);
          // L delivery is independent of stale-claim recovery, even on the same PR.
          for (const receipt of input.state.listPendingPrCommands(
            ref.repo,
            ref.pr,
            new Date(now).toISOString(),
          ) as PrCommandReceipt[]) {
            if (!context.owns()) return;
            const phase = compositePhase(input.state.getCommandWebhook(receipt), receipt);
            if (!LIVE_PR_READ_TABLE[phase])
              await deliverCommand(
                {
                  post: true,
                  state: input.state,
                  ref: { repo: receipt.repo, number: receipt.pr },
                  vcs: provider,
                  expectedBotLogin: identity.expectedBotLogin,
                  ownsCommand: owns,
                  now: input.now ?? Date.now,
                },
                receipt.comment_id,
              );
          }
          if (!owns()) continue;
          if (
            !input.state.listClaimedPrCommands(ref.repo, ref.pr, new Date(now - 10 * 60_000).toISOString())
              .length
          )
            continue;
          const pr = await provider.prInfo({ repo: ref.repo, number: ref.pr });
          if (!owns()) continue;
          const host = buildCommandHost({
            config: input.config,
            repo: configured,
            repoPath: expandPath(configured.path),
            pr,
            provider,
            state: input.state,
            expectedBotLogin: identity.expectedBotLogin,
            ...(input.now ? { now: input.now } : {}),
          });
          try {
            await recoverCommandDelivery({ ...host.opts, post: true, ownsCommand: owns });
          } finally {
            host.release();
          }
        } catch {
          /* Retry unavailable PR reads on the next heartbeat. */
        }
      }
      if (context.owns())
        input.state.pruneWebhookDeliveries(new Date((input.now ?? Date.now)()).toISOString());
    },
    ...(input.shutdownDeadlineMs !== undefined ? { shutdownDeadlineMs: input.shutdownDeadlineMs } : {}),
  });
}
