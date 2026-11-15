import { homedir } from "node:os";
import { SubscriptionCoordinator, SubscriptionLimitError } from "../state/subscription.ts";
import { CodexAuth, CodexAuthInterruptedError, type CodexAuthTask } from "./codex-auth.ts";
import type { CodexEndpoint } from "./codex-capabilities.ts";
import { type CodexCredentialSnapshot, CodexCredentialStore } from "./codex-credentials.ts";
import { isolatedCodexInference, isolatedCodexOAuth } from "./codex-isolation.ts";
import { CodexTransportError, type CodexUsage, codexProtocolFailure } from "./codex-raw-response.ts";
import { type CodexExecutionContext, resolveCodexAuthFile } from "./codex-route.ts";
import { assertCodexResponseSecrets, codexDerivedAccount, codexSecretForms } from "./codex-secrets.ts";
import type { CodexInferenceRequest } from "./codex-worker-protocol.ts";
import type { FatalRunCode } from "./runner.ts";

export function codexFatalCode(error: unknown): FatalRunCode | undefined {
  if (!(error instanceof CodexTransportError)) return undefined;
  switch (error.code) {
    case "auth":
    case "exhausted":
    case "quota_uncertain":
      return error.code;
    case "policy":
    case "protocol":
    case "size":
    case "redirect":
      return "policy";
    default:
      return undefined;
  }
}
/** Per-task auth state; request leases end only after the isolated worker drains.
 * No active conversation is rerouted, and no raw SDK/auth/storage cause escapes. */
export class CodexLifecycle {
  private readonly auth: CodexAuthTask;
  private readonly coordinator: SubscriptionCoordinator;
  private readonly store: CodexCredentialStore;
  private readonly secrets = new Set<string>();
  constructor(
    endpoint: CodexEndpoint,
    context: CodexExecutionContext,
    repositoryRoots: readonly string[],
    private readonly request = isolatedCodexInference,
    oauth = isolatedCodexOAuth,
  ) {
    const home = homedir();
    const authFile = resolveCodexAuthFile(endpoint, context, home, repositoryRoots);
    const store = new CodexCredentialStore({ authFile, context, home, repositoryRoots });
    this.store = store;
    this.auth = new CodexAuth(store, context, { oauth }).task();
    this.coordinator = new SubscriptionCoordinator(store, endpoint.max_concurrency);
  }
  private remember(credentials: CodexCredentialSnapshot["credentials"] | null): void {
    for (const form of codexSecretForms([
      credentials?.access,
      credentials?.refresh,
      credentials?.accountId,
      credentials ? codexDerivedAccount(credentials.access) : undefined,
    ]))
      this.secrets.add(form);
  }
  private checkResponse(
    response: Awaited<ReturnType<typeof isolatedCodexInference>>,
    tools: CodexInferenceRequest["tools"],
  ): void {
    const offered = new Set(tools.map((tool) => tool.name));
    if (response.message.content.some((block) => block.type === "toolCall" && !offered.has(block.name)))
      throw new CodexTransportError("policy", response.usage);
    assertCodexResponseSecrets(response.message, [...this.secrets], response.usage);
  }
  async complete(
    input: Omit<CodexInferenceRequest, "accessToken" | "accountId">,
    signal: AbortSignal,
    deadline: number,
    onFailure: (usage: CodexUsage) => void,
    onAuthRetry: () => void,
    beforeDispatch: () => void = () => {},
    onDispatch: () => void = () => {},
    allowRetries = true,
  ): ReturnType<typeof isolatedCodexInference> {
    const options = { signal, deadline, onDispatch };
    const check = () => {
      if (signal.aborted || Date.now() >= deadline) throw new CodexTransportError("abort");
    };
    let credentials: CodexCredentialSnapshot;
    try {
      check();
      this.remember(this.store.readSnapshot({ allowUnlinked: true })?.credentials ?? null);
      credentials = await this.auth.acquire(options);
      this.remember(credentials.credentials);
    } catch (error) {
      if (error instanceof CodexTransportError) throw error;
      if (error instanceof CodexAuthInterruptedError) check();
      throw new CodexTransportError("auth");
    }
    for (;;) {
      check();
      beforeDispatch();
      try {
        return await this.coordinator.withRequest(
          async () => {
            check();
            try {
              const response = await this.request(
                {
                  ...input,
                  accessToken: credentials.credentials.access,
                  ...(credentials.credentials.accountId
                    ? { accountId: credentials.credentials.accountId }
                    : {}),
                },
                options,
              );
              this.checkResponse(response, input.tools);
              if (signal.aborted || Date.now() >= deadline)
                throw new CodexTransportError("abort", response.usage);
              return response;
            } catch (error) {
              const safe =
                error instanceof CodexTransportError
                  ? error
                  : codexProtocolFailure(undefined, "lifecycle-request");
              onFailure(safe.usage);
              if (safe.code === "exhausted" || safe.code === "quota_uncertain") {
                // Publish while holding the request slot, before any queued task can dispatch.
                try {
                  await this.coordinator.observeExhaustion(
                    safe.code === "exhausted" ? "known" : "uncertain",
                    safe.resetAt,
                    Date.now(),
                    { timeoutMs: 1000 },
                  );
                } catch {
                  throw new CodexTransportError("quota_uncertain");
                }
              }
              throw safe;
            }
          },
          { signal, timeoutMs: Math.max(0, deadline - Date.now()) },
        );
      } catch (error) {
        if (error instanceof SubscriptionLimitError)
          throw new CodexTransportError(
            error.cooldown.classification === "known" ? "exhausted" : "quota_uncertain",
          );
        if (error instanceof CodexTransportError && error.code === "auth" && allowRetries) {
          // A repeated rejection is terminal even if worker/permit draining crossed the deadline.
          if (this.auth.reactiveRefreshUsed) {
            try {
              await this.auth.rejected(credentials, options);
            } catch {
              throw new CodexTransportError("auth");
            }
          }
          try {
            check();
            this.remember(this.store.readSnapshot({ allowUnlinked: true })?.credentials ?? null);
            credentials = await this.auth.rejected(credentials, options);
            this.remember(credentials.credentials);
            onAuthRetry();
            continue;
          } catch (error) {
            if (error instanceof CodexAuthInterruptedError) check();
            throw new CodexTransportError("auth");
          }
        }
        if (error instanceof CodexTransportError) throw error;
        check();
        throw new CodexTransportError("policy");
      }
    }
  }
}
