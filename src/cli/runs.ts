import { billingMoney, renderPrefixCacheDiagnostic } from "../output/summary.ts";
import { StateDb } from "../state/db.ts";

export async function runRunsCommand(
  input: {
    days?: number;
    repo?: string;
    json?: boolean;
    now?: string;
    stdout?: (text: string) => void;
    stderr?: (text: string) => void;
    state?: StateDb;
  } = {},
) {
  const state = input.state ?? (await StateDb.open());
  try {
    const days = input.days ?? 7;
    const now = input.now ?? new Date().toISOString();
    const windowStart = new Date(Date.parse(now) - days * 24 * 60 * 60 * 1000).toISOString();
    const rows = state.listRuns({ sinceDays: days, now, ...(input.repo ? { repo: input.repo } : {}) });
    const runs = rows.map((run) => {
      const detail = state.getRun(run.id);
      const reviewers = reviewerMetrics(detail?.instances ?? []);
      const detailsUnknown =
        detail?.instances.some((instance) => instance.usage_detail_complete === false) ||
        detail?.stage_attempts?.some((attempt) => attempt.usage_detail_complete === false);
      const cacheUnknown =
        detail?.instances.some(
          (instance) =>
            instance.cache_read_complete === false ||
            (instance.cache_read_complete === undefined &&
              instance.usage_detail_complete === false &&
              instance.cached_input_tokens === undefined),
        ) || detail?.stage_attempts?.some((attempt) => attempt.usage_detail_complete === false);
      const fallbacks = new Map<string, { from: string; endpoint: string }>();
      for (const instance of detail?.instances ?? [])
        for (const route of [instance, ...(instance.provenance?.attempts ?? [])])
          if (route.fallback_from && route.endpoint)
            fallbacks.set(`${route.fallback_from}/${route.endpoint}`, {
              from: route.fallback_from,
              endpoint: route.endpoint,
            });
      for (const route of detail?.stage_attempts ?? [])
        if (route.fallback_from && route.endpoint)
          fallbacks.set(`${route.fallback_from}/${route.endpoint}`, {
            from: route.fallback_from,
            endpoint: route.endpoint,
          });
      return {
        id: run.id,
        started_at: run.started_at,
        repo: run.repo,
        pr: run.pr,
        mode: run.mode,
        profile: run.profile,
        planned: run.planned ?? null,
        completed: detail?.completed ?? null,
        successful: run.successful ?? detail?.successful ?? null,
        failed: run.failed ?? detail?.failed ?? null,
        skipped: detail ? skippedTotal(detail.skipped) : null,
        chunks_reused: run.chunks_reused,
        cache: run.cache ?? null,
        tasks_reused: run.tasks_reused ?? null,
        tasks_total: run.tasks_total ?? null,
        findings_n: run.findings_n,
        tokens_input: cacheUnknown ? null : run.tokens_input,
        tokens_cache_read: cacheUnknown ? null : run.tokens_cache_read,
        tokens_output: run.tokens_output,
        cost_usd: run.cost_usd,
        cost_complete: run.cost_complete,
        ...(detailsUnknown ? { usage_detail_complete: false } : {}),
        ...(cacheUnknown
          ? {
              cost_note:
                "Conservative configured-price cost; unknown cache charged at full input rate, not an exact invoice",
            }
          : {}),
        ...(run.cost_components === undefined ? {} : { cost_components: run.cost_components }),
        prefix_cache_hits: run.prefix_cache_hits ?? null,
        prefix_cache_measured: run.prefix_cache_measured ?? null,
        bench_recall: run.bench_recall ?? null,
        bench_precision: run.bench_precision ?? null,
        bench_coverage: run.bench_coverage ?? null,
        bench_status: run.bench_status ?? null,
        status: run.status ?? "completed",
        reviewers,
        ...(fallbacks.size ? { fallbacks: [...fallbacks.values()] } : {}),
      };
    });
    const decisions = {
      window_start: windowStart,
      questions: state.decisionAccounting({
        since: windowStart,
        ...(input.repo ? { repo: input.repo } : {}),
      }),
    };
    const stderr = input.stderr ?? console.error;
    for (const run of runs)
      stderr(
        `Reviewer metrics ${run.id}: ${
          run.reviewers
            .map(
              (reviewer) =>
                `${reviewer.source} tasks=${reviewer.tasks} turns=${reviewer.turns_mean ?? "null"}/${reviewer.turns_n} tool_reads=${reviewer.tool_reads_mean ?? "null"}/${reviewer.tool_reads_n} redundant=${reviewer.redundant_searches ?? "null"} read_targets=${
                  reviewer.read_targets
                    ? Object.entries(reviewer.read_targets)
                        .map(
                          ([category, count]) =>
                            `${category}:${count}/${reviewer.read_target_shares?.[category as keyof typeof reviewer.read_target_shares]?.toFixed(3) ?? "null"}`,
                        )
                        .join(",")
                    : "null"
                }/${reviewer.read_target_samples}+${reviewer.read_target_incomplete_samples} incomplete`,
            )
            .join("; ") || "none"
        }`,
      );
    if (input.json) input.stdout?.(JSON.stringify({ runs, decisions }));
    else {
      input.stdout?.(
        "date\trepo\tpr/mode\tprofile\tplanned/completed/successful/failed\tskipped\treused\tcache tasks\tprefix cache\tfindings\tfresh in\tcached\tout\t$\trecall\tprecision\tcoverage\tbench\tstatus",
      );
      for (const run of runs)
        input.stdout?.(
          [
            run.started_at,
            run.repo,
            run.pr == null ? run.mode : `#${run.pr}/${run.mode}`,
            run.profile,
            [run.planned, run.completed, run.successful, run.failed].map((count) => count ?? "-").join("/"),
            run.skipped ?? "-",
            run.chunks_reused,
            run.cache
              ? `${run.cache.status}:${run.cache.reused}/${run.cache.total}; ${run.tasks_reused ?? "-"}/${run.tasks_total ?? "-"}${run.cache.failure ? `; failure ${run.cache.failure.phase}/${run.cache.failure.cause}` : ""}`
              : "unknown",
            renderPrefixCacheDiagnostic(run.prefix_cache_hits, run.prefix_cache_measured) ?? "-",
            run.findings_n,
            run.tokens_input ?? "unavailable",
            run.tokens_cache_read ?? "unavailable",
            run.tokens_output,
            (run.cost_usd == null
              ? "-"
              : billingMoney(run.cost_usd, run.cost_complete, run.cost_components)) +
              (run.fallbacks?.length
                ? `; ${run.fallbacks.map((route) => `Explicit fallback: ${route.from} → ${route.endpoint}`).join("; ")}`
                : ""),
            run.bench_recall == null ? "—" : run.bench_recall.toFixed(3),
            run.bench_precision == null ? "—" : run.bench_precision.toFixed(3),
            run.bench_coverage == null ? "—" : run.bench_coverage.toFixed(3),
            run.bench_status ?? "—",
            run.status,
          ].join("\t"),
        );
      stderr(`Decision accounting (window start: ${decisions.window_start})`);
      stderr("question\tcalls\tused\tused_fraction\tmedian_latency_ms");
      for (const question of decisions.questions)
        stderr(
          [
            question.question,
            question.calls,
            question.used,
            question.used_fraction ?? "null",
            question.median_latency_ms ?? "null",
          ].join("\t"),
        );
    }
    return { exitCode: 0, runs, decisions };
  } finally {
    if (!input.state) state.close();
  }
}

function skippedTotal(skipped: Record<string, unknown>): number {
  return Object.values(skipped).reduce<number>(
    (total, count) =>
      typeof count === "number" && Number.isFinite(count) && count >= 0 ? total + count : total,
    0,
  );
}

type ReviewerMetric = {
  source: string;
  tasks: number;
  turns_mean: number | null;
  turns_n: number;
  tool_reads_mean: number | null;
  tool_reads_n: number;
  redundant_searches: number | null;
  read_targets: Record<"caller" | "other_changed" | "chunk" | "unrelated" | "unknown", number> | null;
  read_target_shares: Record<"caller" | "other_changed" | "chunk" | "unrelated" | "unknown", number> | null;
  read_target_samples: number;
  read_target_incomplete_samples: number;
};

function reviewerMetrics(
  instances: NonNullable<ReturnType<StateDb["getRun"]>>["instances"],
): ReviewerMetric[] {
  const groups = new Map<string, typeof instances>();
  for (const instance of instances)
    groups.set(instance.reviewer, [...(groups.get(instance.reviewer) ?? []), instance]);
  return [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([source, group]) => {
      const complete = group.filter((instance) => instance.usage_complete === true);
      const readable = group.filter((instance) => {
        const attempts = instance.provenance?.attempts;
        return (
          attempts !== undefined &&
          attempts.length > 0 &&
          !attempts.some((attempt) => attempt.tool_evidence_truncated)
        );
      });
      const redundant = group.filter((instance) => instance.redundant_searches !== undefined);
      const targetSamples = group.filter((instance) => instance.read_targets !== undefined);
      const completeTargetSamples = targetSamples.filter((instance) => !instance.read_targets_incomplete);
      const readTargets = completeTargetSamples.reduce(
        (counts, instance) => {
          for (const [category, count] of Object.entries(instance.read_targets ?? {}))
            counts[category as keyof typeof counts] += count;
          return counts;
        },
        { caller: 0, other_changed: 0, chunk: 0, unrelated: 0, unknown: 0 },
      );
      const readTargetTotal = Object.values(readTargets).reduce((total, count) => total + count, 0);
      const readTargetShares = readTargetTotal
        ? {
            caller: readTargets.caller / readTargetTotal,
            other_changed: readTargets.other_changed / readTargetTotal,
            chunk: readTargets.chunk / readTargetTotal,
            unrelated: readTargets.unrelated / readTargetTotal,
            unknown: readTargets.unknown / readTargetTotal,
          }
        : null;
      const turns = complete.reduce((total, instance) => total + (instance.usage?.turns ?? 0), 0);
      const reads = readable.reduce(
        (total, instance) =>
          total +
          (instance.provenance?.attempts ?? []).reduce(
            (count, attempt) => count + (attempt.tool_evidence?.length ?? 0),
            0,
          ),
        0,
      );
      return {
        source,
        tasks: group.length,
        turns_mean: complete.length ? turns / complete.length : null,
        turns_n: complete.length,
        tool_reads_mean: readable.length ? reads / readable.length : null,
        tool_reads_n: readable.length,
        redundant_searches: redundant.length
          ? redundant.reduce((total, instance) => total + (instance.redundant_searches ?? 0), 0)
          : null,
        read_targets: completeTargetSamples.length ? readTargets : null,
        read_target_shares: completeTargetSamples.length ? readTargetShares : null,
        read_target_samples: completeTargetSamples.length,
        read_target_incomplete_samples: targetSamples.length - completeTargetSamples.length,
      };
    });
}
