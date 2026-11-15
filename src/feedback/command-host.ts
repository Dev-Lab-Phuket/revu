import {
  type CommandHostInput as PollCommandHostInput,
  buildCommandHost as buildPollCommandHost,
} from "../cli/command-host.ts";
import type { Runner } from "../runner/runner.ts";
import type { IssueComment } from "../vcs/provider.ts";
import { type DispatchEffect, leaseOwnership } from "../webhook/lifecycle.ts";
import { type CommandExecutorOptions, processPrCommand } from "./command-executor.ts";

export { reviewModelOverrides } from "../cli/command-host.ts";

export interface CommandHostInput extends PollCommandHostInput {
  signal?: AbortSignal;
  /** Called once before the first irreversible execution effect (Runner, review POST or prompt publication).
   * Throwing prevents dispatch. Route preparation and budget refusals do not count.
   */
  onDispatch?: (effect: DispatchEffect, preparedHead?: string) => void;
  ownsCommand?: CommandExecutorOptions["ownsCommand"];
  beforeDispatch?: CommandExecutorOptions["beforeDispatch"];
  maxCommandAgeHours?: number;
  alreadyAcknowledged?: CommandExecutorOptions["alreadyAcknowledged"];
  now?: () => number;
  promptOnlyFix?: boolean;
  claimCommand?: CommandExecutorOptions["claimCommand"];
  onClaim?: (token: string) => void;
}

/** Webhook adapter over the polling host, not a second execution pipeline.
 * `opts` remains available for integrations that own their executor lifecycle;
 * `process` supplies the shared single-comment executor and finally cleanup.
 */
export function buildCommandHost(input: CommandHostInput) {
  const abortController = new AbortController();
  const signals = [abortController.signal, input.signal, input.deps?.signal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const signal = AbortSignal.any(signals);
  let dispatched = false;
  let claimToken: string | undefined;
  const owns = leaseOwnership(
    () => !signal.aborted && (input.ownsCommand?.() ?? true),
    () => abortController.abort(new Error("Command ownership lost")),
  );
  const beforeEffect = (effect: DispatchEffect, effectSignal = signal, preparedHead?: string) => {
    effectSignal.throwIfAborted();
    if (!owns()) signal.throwIfAborted();
    if (!dispatched) {
      input.onDispatch?.(effect, preparedHead);
      effectSignal.throwIfAborted();
      dispatched = true;
    }
  };
  // Decorate the pipeline's snapshot-bound runner instead of constructing an unbound one.
  const wrapRunner = (base: Runner, preparedHead?: string): Runner => {
    const runner = input.wrapRunner ? input.wrapRunner(base, preparedHead) : base;
    const executionSignature = runner.executionSignature?.bind(runner);
    return {
      get name() {
        return runner.name;
      },
      check: () => runner.check(),
      billingForModel: (model) => runner.billingForModel?.(model),
      signature: async (model, agent) => runner.signature?.(model, agent) ?? null,
      // Absence selects the pipeline's signature fallback; null explicitly invalidates reuse.
      ...(executionSignature ? { executionSignature } : {}),
      freezeRoutes: async (models, announce, routeSignal) => {
        signal.throwIfAborted();
        await runner.freezeRoutes?.(
          models,
          announce,
          routeSignal ? AbortSignal.any([signal, routeSignal]) : signal,
        );
      },
      run: async (options) => {
        const runSignal = options.signal ? AbortSignal.any([signal, options.signal]) : signal;
        beforeEffect("runner", runSignal, preparedHead);
        return runner.run({ ...options, signal: runSignal });
      },
    };
  };
  const host = buildPollCommandHost({
    ...input,
    ...(input.onDispatch
      ? {
          persistCommandDispatch: (effect: DispatchEffect, preparedHead?: string) =>
            beforeEffect(effect, signal, preparedHead),
        }
      : {}),
    wrapRunner,
    onBeforeReviewPost: () => {
      beforeEffect("review-post", host.reviewSignal);
      input.onBeforeReviewPost?.();
    },
    deps: { ...input.deps, signal },
  });
  const { fix, ...promptOptions } = host.opts;
  const opts: CommandExecutorOptions = {
    ...promptOptions,
    ...(!input.promptOnlyFix && fix ? { fix } : {}),
    ...(input.claimCommand ? { claimCommand: input.claimCommand } : {}),
    onClaim: (token, commentId) => {
      claimToken = token;
      host.opts.onClaim?.(token, commentId);
      input.onClaim?.(token);
    },
    ownsCommand: () => (host.opts.ownsCommand?.() ?? true) && owns(),
    ...(input.beforeDispatch ? { beforeDispatch: input.beforeDispatch } : {}),
    maxCommandAgeHours: input.maxCommandAgeHours ?? input.config.webhook.max_command_age_hours,
    ...(input.alreadyAcknowledged ? { alreadyAcknowledged: true } : {}),
    ...(input.now ? { now: input.now } : {}),
  };
  return {
    ...host,
    opts,
    /** Conservative boundary: first Runner/review POST or durable prompt intent, not proven acceptance. */
    get dispatched() {
      return dispatched;
    },
    get claimToken() {
      return claimToken;
    },
    abort: (reason?: unknown) => abortController.abort(reason),
    async process(comment: IssueComment) {
      try {
        signal.throwIfAborted();
        return await processPrCommand(opts, comment);
      } finally {
        host.release();
      }
    },
  };
}
