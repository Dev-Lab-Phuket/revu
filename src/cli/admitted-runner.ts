import { AdmissionRefusedError, RunFailure, type Runner } from "../runner/runner.ts";
import { dispatchBudgetAvailable } from "../webhook/lifecycle.ts";

/** Shared admission for model execution and model-free X publication. */
export function admitDailyBudget(
  spend: { cost_usd: number; cost_complete: boolean },
  limit: number,
  billing?: string,
): void {
  if (!dispatchBudgetAvailable(spend, limit, billing))
    throw new AdmissionRefusedError(
      "Daily dollar budget unavailable for effective route",
      {
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        steps: 0,
        usageComplete: true,
      },
      undefined,
      "policy",
    );
}

/** Admit once at actual dispatch; route discovery and signatures remain model-free. */
export function admittedRunner(base: Runner, admit: () => void): Runner {
  let admitted = false;
  let failure: RunFailure | undefined;
  const signature = base.signature?.bind(base);
  const executionSignature = base.executionSignature?.bind(base);
  const freezeRoutes = base.freezeRoutes?.bind(base);
  return {
    name: base.name,
    ...(base.billingForModel ? { billingForModel: base.billingForModel.bind(base) } : {}),
    check: () => base.check(),
    ...(signature ? { signature } : {}),
    ...(executionSignature ? { executionSignature } : {}),
    ...(freezeRoutes ? { freezeRoutes } : {}),
    async run(options) {
      if (failure) throw failure;
      if (!admitted) {
        try {
          admit();
          admitted = true;
        } catch (cause) {
          failure = new RunFailure(
            "Model execution admission failed",
            {
              usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
              steps: 0,
              usageComplete: true,
            },
            cause instanceof Error ? cause : new Error(String(cause)),
            "policy",
          );
          throw failure;
        }
      }
      return base.run(options);
    },
  };
}

/** A live per-call fence, independent of once-only execution admission. */
export function guardedRunner(base: Runner, guard: () => void): Runner {
  const metadata = admittedRunner(base, () => {});
  return {
    ...metadata,
    async run(options) {
      try {
        guard();
      } catch (cause) {
        throw new RunFailure(
          `Model execution ownership lost: ${cause instanceof Error ? cause.message : String(cause)}`,
          {
            usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
            steps: 0,
            usageComplete: true,
          },
          cause instanceof Error ? cause : new Error(String(cause)),
          "policy",
        );
      }
      return base.run(options);
    },
  };
}

/** Check the live dollar ledger at every dispatch, after authoritative route freezing. */
export function dailyBudgetRunner(
  base: Runner,
  accounting: () => { cost_usd: number; cost_complete: boolean },
  limit: number,
  onDispatch?: () => void,
): Runner {
  const guarded = admittedRunner(base, () => {});
  return {
    ...guarded,
    async run(options) {
      admitDailyBudget(
        accounting(),
        limit,
        options.model ? base.billingForModel?.(options.model) : undefined,
      );
      onDispatch?.();
      return base.run(options);
    },
  };
}
