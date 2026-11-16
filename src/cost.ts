import { isSafeEndpointAlias, safeMetadataString } from "./provenance.ts";
import { type PartialRunResult, type Runner, partialRun } from "./runner/runner.ts";
import type { ModelStats, ReviewerInstanceStats } from "./types.ts";

/** Only accounting and host-selected route fields may leave a stage. */
export type StageAttemptCost = Pick<
  PartialRunResult,
  "billing" | "backend" | "provider" | "endpoint" | "fallback_from" | "usage" | "cost_reported"
> & { usage_complete?: boolean; usage_detail_complete?: boolean };
export type StageCostRecord = StageAttemptCost & { stage: string; model: string };

export function validateStageCosts(value: unknown): asserts value is StageCostRecord[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 100000) throw new Error("invalid stage costs");
  for (const item of value) {
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(item)) ||
      Object.keys(item).some(
        (key) =>
          ![
            "stage",
            "model",
            "usage",
            "usage_complete",
            "usage_detail_complete",
            "billing",
            "backend",
            "provider",
            "endpoint",
            "fallback_from",
            "cost_reported",
          ].includes(key),
      ) ||
      typeof item.stage !== "string" ||
      !/^[a-zA-Z0-9_.:/-]{1,256}$/.test(item.stage) ||
      !safeMetadataString(item.model) ||
      !item.usage ||
      typeof item.usage !== "object" ||
      Array.isArray(item.usage) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(item.usage)) ||
      !measuredUsage(item.usage) ||
      Object.keys(item.usage).some(
        (key) =>
          ![
            "input",
            "cache_read",
            "cache_write",
            "output",
            "reasoning",
            "turns",
            "first_turn_cache_read",
          ].includes(key),
      ) ||
      (item.usage_complete !== undefined && typeof item.usage_complete !== "boolean") ||
      (item.usage_detail_complete !== undefined && typeof item.usage_detail_complete !== "boolean") ||
      (item.billing !== undefined && !["api", "subscription"].includes(item.billing)) ||
      [item.endpoint, item.fallback_from].some((v) => v !== undefined && !isSafeEndpointAlias(v)) ||
      [item.backend, item.provider].some(
        (v) =>
          v !== undefined &&
          (typeof v !== "string" ||
            v.length < 1 ||
            v.length > 255 ||
            [...v].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)),
      ) ||
      (item.cost_reported !== undefined &&
        (typeof item.cost_reported !== "number" ||
          !Number.isFinite(item.cost_reported) ||
          item.cost_reported < 0))
    )
      throw new Error("invalid stage costs");
  }
}

export function stageAttemptCost(
  value: Partial<PartialRunResult> | undefined,
  failed = false,
): StageAttemptCost {
  const costReported = value?.cost_reported;
  return {
    usage: pricingUsage(value?.usage),
    usage_complete: !failed && measuredUsage(value?.usage) && value?.usageComplete !== false,
    ...(value?.usageDetailsComplete === undefined
      ? {}
      : { usage_detail_complete: value.usageDetailsComplete }),
    ...(value?.billing === undefined ? {} : { billing: value.billing }),
    ...(value?.backend === undefined ? {} : { backend: value.backend }),
    ...(value?.provider === undefined ? {} : { provider: value.provider }),
    ...(value?.endpoint === undefined ? {} : { endpoint: value.endpoint }),
    ...(value?.fallback_from === undefined ? {} : { fallback_from: value.fallback_from }),
    ...(costReported === undefined ? {} : { cost_reported: costReported }),
  };
}

export async function captureStageCosts<T extends object>(
  runner: Runner,
  execute: (runner: Runner) => Promise<T>,
  partial: (error: unknown) => object | undefined,
  retainFailure?: (error: unknown, attempts: StageAttemptCost[]) => unknown,
): Promise<T> {
  const attempts: StageAttemptCost[] = [];
  let dispatched = 0;
  const record = (index: number, value: PartialRunResult | undefined, failed = false) => {
    attempts[index] = stageAttemptCost(value, failed);
  };
  const signature = runner.signature?.bind(runner);
  const executionSignature = runner.executionSignature?.bind(runner);
  const freezeRoutes = runner.freezeRoutes?.bind(runner);
  const tracked: Runner = {
    name: runner.name,
    ...(runner.billingForModel ? { billingForModel: runner.billingForModel.bind(runner) } : {}),
    check: () => runner.check(),
    ...(signature ? { signature } : {}),
    ...(executionSignature ? { executionSignature } : {}),
    ...(freezeRoutes ? { freezeRoutes } : {}),
    async run(options) {
      const index = dispatched++;
      try {
        const result = await runner.run(options);
        record(index, result);
        return result;
      } catch (error) {
        record(index, partialRun(error), true);
        throw error;
      }
    },
  };
  try {
    const result = await execute(tracked);
    return attempts.length ? Object.assign(result, { attempt_costs: attempts }) : result;
  } catch (error) {
    if (retainFailure) throw retainFailure(error, attempts);
    const result = partial(error);
    if (result && attempts.length) Object.assign(result, { attempt_costs: attempts });
    const aggregatePartial = partialRun(error);
    if (aggregatePartial && attempts.length) Object.assign(aggregatePartial, { attempt_costs: attempts });
    throw error;
  }
}

export interface ModelPrice {
  input: number;
  cached_input?: number | undefined;
  output: number;
  cache_write?: number | undefined;
}

export type Prices = Record<string, ModelPrice>;
type Usage = NonNullable<ReviewerInstanceStats["usage"]>;

export interface ReportedCostAccumulator {
  add(cost_reported: number | undefined): void;
  readonly cost_reported: number | undefined;
}

export function reportedCostAccumulator(): ReportedCostAccumulator {
  let calls = 0;
  let total = 0;
  let complete = true;
  return {
    add(cost_reported) {
      calls++;
      if (typeof cost_reported === "number" && Number.isFinite(cost_reported) && cost_reported >= 0) {
        total += cost_reported;
      } else {
        complete = false;
      }
    },
    get cost_reported() {
      return calls && complete ? total : undefined;
    },
  };
}

export function calculateCost(
  modelId: string | undefined,
  usage: Pick<Usage, "input" | "cache_read" | "cache_write" | "output" | "reasoning">,
  prices: Prices,
): { cost_usd: number; priced: boolean } {
  const price = modelId ? prices[modelId] : undefined;
  if (!price) return { cost_usd: 0, priced: false };
  const million = 1_000_000;
  return {
    cost_usd:
      (usage.input * price.input +
        usage.cache_read * (price.cached_input ?? price.input * 0.1) +
        usage.cache_write * (price.cache_write ?? price.input) +
        (usage.output + usage.reasoning) * price.output) /
      million,
    priced: true,
  };
}

export type CostComponents = Partial<
  Record<"api" | "subscription" | "unknown", { cost_usd: number; cost_complete: boolean }>
>;

/** Dollar-spend guards exclude subscription notional accounting, never display totals. */
export function realSpendCost(value: {
  cost_usd: number;
  cost_complete: boolean;
  cost_components?: CostComponents;
}): { cost_usd: number; cost_complete: boolean } {
  if (!value.cost_components || !Object.keys(value.cost_components).length)
    return { cost_usd: value.cost_usd, cost_complete: value.cost_complete };
  const components = [value.cost_components.api, value.cost_components.unknown];
  return {
    cost_usd: components.reduce((sum, component) => sum + (component?.cost_usd ?? 0), 0),
    cost_complete: components.every((component) => component?.cost_complete !== false),
  };
}

/** Strict shared persistence/protocol boundary; accepts no native or credential metadata. */
export function validateCostComponents(value: unknown): asserts value is CostComponents | undefined {
  if (value === undefined) return;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    throw new Error("invalid cost components");
  for (const [billing, component] of Object.entries(value)) {
    if (
      !["api", "subscription", "unknown"].includes(billing) ||
      !component ||
      typeof component !== "object" ||
      Array.isArray(component) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(component)) ||
      Object.keys(component).length !== 2 ||
      !Object.keys(component).every((key) => key === "cost_usd" || key === "cost_complete") ||
      typeof component.cost_usd !== "number" ||
      !Number.isFinite(component.cost_usd) ||
      component.cost_usd < 0 ||
      typeof component.cost_complete !== "boolean"
    )
      throw new Error("invalid cost components");
  }
}

function measuredUsage(usage: Usage | undefined): usage is Usage {
  return (
    !!usage &&
    ["input", "cache_read", "cache_write", "output", "reasoning", "turns"].every((key) => {
      const value = usage[key as keyof Usage];
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
    })
  );
}

function pricingUsage(usage: Usage | undefined): Usage {
  const value = (key: keyof Usage) => {
    const measured = usage?.[key];
    return typeof measured === "number" && Number.isSafeInteger(measured) && measured >= 0 ? measured : 0;
  };
  return {
    input: value("input"),
    cache_read: value("cache_read"),
    cache_write: value("cache_write"),
    output: value("output"),
    reasoning: value("reasoning"),
    turns: value("turns"),
  };
}

function instanceCost(
  instance: Pick<
    ReviewerInstanceStats,
    "usage" | "usage_complete" | "billing" | "cost_reported" | "provenance"
  >,
  model: string,
  prices: Prices,
  stageAttempts?: StageAttemptCost[],
) {
  const attempts = instance.provenance?.attempts;
  // Attempt accounting is authoritative only for new, route-aware provenance.
  // Historical rows retain the old aggregate cost contract.
  const items = stageAttempts?.length
    ? stageAttempts
    : attempts?.some((attempt) => attempt.billing !== undefined)
      ? attempts
      : [instance];
  let cost_usd = 0;
  let priced = true;
  let complete = true;
  const components: CostComponents = {};
  for (const item of items) {
    const usage = pricingUsage(item.usage);
    const calculated = calculateCost(model, usage, prices);
    const reported = item.cost_reported;
    const hasReported =
      item.billing !== "subscription" &&
      item.usage_complete !== false &&
      typeof reported === "number" &&
      Number.isFinite(reported) &&
      reported >= 0;
    const cost = hasReported ? { cost_usd: reported, priced: true } : calculated;
    const costComplete = cost.priced && measuredUsage(item.usage) && item.usage_complete !== false;
    const billing = item.billing ?? "unknown";
    const component = components[billing] ?? { cost_usd: 0, cost_complete: true };
    component.cost_usd += cost.cost_usd;
    component.cost_complete &&= costComplete;
    components[billing] = component;
    cost_usd += cost.cost_usd;
    priced &&= cost.priced;
    complete &&= costComplete;
  }
  complete &&= instance.usage_complete !== false;
  if (instance.usage_complete === false) {
    for (const component of Object.values(components)) component.cost_complete = false;
  }
  return { cost_usd, priced, complete, components };
}

function addComponents(target: CostComponents, source: CostComponents): void {
  for (const billing of ["api", "subscription", "unknown"] as const) {
    const incoming = source[billing];
    if (!incoming) continue;
    const component = target[billing] ?? { cost_usd: 0, cost_complete: true };
    component.cost_usd += incoming.cost_usd;
    component.cost_complete &&= incoming.cost_complete;
    target[billing] = component;
  }
}

export interface ReviewerUsageCostTotals {
  cost_components?: CostComponents;
  usage_detail_complete?: boolean;
  /** In-memory cache availability; persisted evidence is cached_input_tokens. */
  cache_detail_complete?: boolean;
  measured_cache_input?: number;
  measured_cache_read?: number;
  tokens_input: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  tokens_output: number;
  tokens_reasoning: number;
  cost_usd: number;
  cost_complete: boolean;
  unpriced_models: string[];
  model: string;
  variant?: ReviewerInstanceStats["variant"];
  runs: number;
}

export interface UsageCostTotals extends Omit<ReviewerUsageCostTotals, "model" | "runs"> {
  stage_attempts?: StageCostRecord[];
  reviewers: Map<string, ReviewerUsageCostTotals>;
}

export function aggregateInstanceCosts(
  instances: ReviewerInstanceStats[],
  models: ModelStats,
  prices: Prices,
): UsageCostTotals {
  const total: UsageCostTotals = {
    tokens_input: 0,
    tokens_cache_read: 0,
    tokens_cache_write: 0,
    tokens_output: 0,
    tokens_reasoning: 0,
    cost_usd: 0,
    cost_complete: true,
    unpriced_models: [],
    reviewers: new Map(),
  };
  for (const instance of instances) {
    const usage = pricingUsage(instance.usage);
    const model = instance.model ?? models[instance.reviewer] ?? instance.reviewer;
    const cost = instanceCost(instance, model, prices);
    const reviewerKey =
      instance.model === undefined && instance.classification === undefined
        ? instance.reviewer
        : [
            instance.reviewer,
            model,
            instance.variant ?? "historical",
            instance.classification ?? "historical",
          ].join("/");
    const reviewer: ReviewerUsageCostTotals = total.reviewers.get(reviewerKey) ?? {
      tokens_input: 0,
      tokens_cache_read: 0,
      tokens_cache_write: 0,
      tokens_output: 0,
      tokens_reasoning: 0,
      cost_usd: 0,
      cost_complete: true,
      unpriced_models: [],
      model,
      variant: instance.variant,
      runs: 0,
    };
    const detailsKnown = instance.usage_detail_complete !== false;
    const cacheKnown =
      instance.cache_read_complete ?? (detailsKnown || instance.cached_input_tokens !== undefined);
    if (!cacheKnown) {
      total.cache_detail_complete = false;
      reviewer.cache_detail_complete = false;
    }
    if (!detailsKnown) {
      total.usage_detail_complete = false;
      reviewer.usage_detail_complete = false;
    }
    if (cacheKnown && instance.usage_complete !== false) {
      for (const row of [total, reviewer]) {
        row.measured_cache_input = (row.measured_cache_input ?? 0) + usage.input;
        row.measured_cache_read = (row.measured_cache_read ?? 0) + usage.cache_read;
      }
    }
    for (const key of [
      "tokens_input",
      "tokens_cache_read",
      "tokens_cache_write",
      "tokens_output",
      "tokens_reasoning",
    ] as const) {
      const usageKey = key.replace("tokens_", "") as keyof Usage;
      total[key] += usage[usageKey] as number;
      reviewer[key] += usage[usageKey] as number;
    }
    total.cost_usd += cost.cost_usd;
    reviewer.cost_usd += cost.cost_usd;
    total.cost_complete &&= cost.complete;
    reviewer.cost_complete &&= cost.complete;
    total.cost_components ??= {};
    reviewer.cost_components ??= {};
    addComponents(total.cost_components, cost.components);
    addComponents(reviewer.cost_components, cost.components);
    if (!cost.priced) {
      if (!total.unpriced_models.includes(model)) total.unpriced_models.push(model);
      if (!reviewer.unpriced_models.includes(model)) reviewer.unpriced_models.push(model);
    }
    reviewer.runs++;
    total.reviewers.set(reviewerKey, reviewer);
  }
  total.unpriced_models.sort();
  return total;
}

export function aggregateRunCosts(
  instances: ReviewerInstanceStats[],
  models: ModelStats,
  prices: Prices,
  stages: Array<{
    name: string;
    model: string;
    usage: Usage;
    attempts: number;
    usageComplete?: boolean;
    costReported?: number;
    attempt_costs?: StageAttemptCost[] | undefined;
  }>,
): UsageCostTotals {
  const total = aggregateInstanceCosts(instances, models, prices);
  for (const stage of stages) {
    if (!stage.attempts) continue;
    const cost = instanceCost(
      {
        usage: stage.usage,
        usage_complete: stage.usageComplete ?? true,
        ...(stage.costReported === undefined ? {} : { cost_reported: stage.costReported }),
      },
      stage.model,
      prices,
      stage.attempt_costs,
    );
    if (stage.attempt_costs?.length) {
      total.stage_attempts ??= [];
      total.stage_attempts.push(
        ...stage.attempt_costs.map((attempt) => ({ ...attempt, stage: stage.name, model: stage.model })),
      );
    }
    total.cost_components ??= {};
    addComponents(total.cost_components, cost.components);
    const row: ReviewerUsageCostTotals = {
      tokens_input: stage.usage.input,
      tokens_cache_read: stage.usage.cache_read,
      tokens_cache_write: stage.usage.cache_write,
      tokens_output: stage.usage.output,
      tokens_reasoning: stage.usage.reasoning,
      cost_usd: cost.cost_usd,
      cost_complete: cost.complete,
      cost_components: cost.components,
      unpriced_models: cost.priced ? [] : [stage.model],
      model: stage.model,
      runs: stage.attempts,
    };
    // StageAttemptCost has only combined detail availability: unlike reviewer instances,
    // it cannot retain independent cache evidence. Keep stage cache conservative until
    // a separately scoped telemetry contract supports it; do not infer known zero.
    if (stage.attempt_costs?.some((attempt) => attempt.usage_detail_complete === false)) {
      row.usage_detail_complete = false;
      total.usage_detail_complete = false;
      row.cache_detail_complete = false;
      total.cache_detail_complete = false;
    }
    const measured = stage.attempt_costs?.filter(
      (attempt) => attempt.usage_detail_complete !== false && attempt.usage_complete !== false,
    );
    const cacheInput = measured
      ? measured.reduce((sum, attempt) => sum + attempt.usage.input, 0)
      : row.usage_detail_complete === false
        ? 0
        : stage.usage.input;
    const cacheRead = measured
      ? measured.reduce((sum, attempt) => sum + attempt.usage.cache_read, 0)
      : row.usage_detail_complete === false
        ? 0
        : stage.usage.cache_read;
    row.measured_cache_input = cacheInput;
    row.measured_cache_read = cacheRead;
    total.measured_cache_input = (total.measured_cache_input ?? 0) + cacheInput;
    total.measured_cache_read = (total.measured_cache_read ?? 0) + cacheRead;
    total.reviewers.set(stage.name, row);
    total.tokens_input += row.tokens_input;
    total.tokens_cache_read += row.tokens_cache_read;
    total.tokens_cache_write += row.tokens_cache_write;
    total.tokens_output += row.tokens_output;
    total.tokens_reasoning += row.tokens_reasoning;
    total.cost_usd += row.cost_usd;
    total.cost_complete &&= row.cost_complete;
    if (!cost.priced && !total.unpriced_models.includes(stage.model)) total.unpriced_models.push(stage.model);
  }
  total.unpriced_models.sort();
  return total;
}
