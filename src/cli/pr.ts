import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { parse } from "yaml";
import { captureBenchmarkSnapshot } from "../bench/snapshot.ts";
import { type Config, DIRECT_MIGRATION, defaultConfigDir, resolveRepoRuntimeConfig } from "../config.ts";
import { type GitNexusSnapshotPreparation, prepareGitNexusSnapshot } from "../context/gitnexus-snapshot.ts";
import type { ContextProvider } from "../context/provider.ts";
import { qmdEvidence } from "../context/qmd.ts";
import { type StageAttemptCost, aggregateRunCosts, calculateCost, realSpendCost } from "../cost.ts";
import { estimatedMeteredReviewCost, selectCostGuard } from "../cost-guard.ts";
import { Context7DocumentationProvider } from "../documentation.ts";
import { GitHubAppAuth } from "../github-app.ts";
import {
  type ChunkRerunManifestV3,
  type ReviewChunk,
  buildRecordedRunInput,
  chunkReviewInput,
  recordedRunInputRef,
  rerunManifestV3Digest,
} from "../input/chunk.ts";
import { gateChunkDocumentationFinding, prepareChunkDocumentation } from "../input/docs-drift.ts";
import { enrichCallerContext, git, loadReviewedSources } from "../input/git.ts";
import { wholeComparisonPack } from "../input/pack.ts";
import { type PreparedPrInput, preparePrInput } from "../input/pr.ts";
import { detectTrivialChange, effectiveReviewIgnore, selectReviewInput } from "../input/selection.ts";
import { LearningStore } from "../memory/learnings.ts";
import type { MemoryProvider } from "../memory/provider.ts";
import { modelForReviewer, resolveEffectiveModels } from "../model-overrides.ts";
import { DEBUG_ARTIFACT_WARNING, createDebugArtifactSink } from "../output/debug-artifacts.ts";
import {
  type DocumentationOutput,
  documentationOutput,
  documentationSuppressionReasonCode,
} from "../output/documentation.ts";
import { renderFixPrompt } from "../output/fix-prompt.ts";
import { buildGithubReviewPlan } from "../output/github.ts";
import {
  type FinalJsonOutput,
  JsonEventSink,
  MAX_OUTPUT_EVENT_BYTES,
  type OutputEvent,
  type OutputFormat,
  type OutputPlan,
  type OutputRerun,
  type OutputStats,
  outputEventSize,
  serializeFinalJson,
  toOutputStageCost,
  toOutputStats,
} from "../output/protocol.ts";
import { renderVerifierUncertainty } from "../output/report.ts";
import { prepareInlineSuggestions } from "../output/suggestion-source.ts";
import { renderPrSummary } from "../output/summary.ts";
import { canonicalPath, expandPath, parseGithubOrigin } from "../path.ts";
import { optionalEquivalenceReservation, postReviewRunCount } from "../plan-guard.ts";
import { matchingSecurityPaths, resolveProfile, reviewInputSize } from "../profile.ts";
import {
  buildContextProvider,
  buildGithubVcsProvider,
  buildMemoryProvider,
  buildTuiHitFilter,
} from "../providers.ts";
import { coderabbitNitpicks, matchRulesWithDiagnostics } from "../rules/coderabbit.ts";
import { resolveRepoConfig } from "../rules/config.ts";
import { resolveCustomAgents } from "../rules/custom-agents.ts";
import { preflightCodexModels } from "../runner/codex-route.ts";
import type { DecisionClient } from "../runner/decision.ts";
import { createDecisionClient } from "../runner/decision-factory.ts";
import { runSignalLifecycle } from "../runner/process.ts";
import { createRunner } from "../runner/routing.ts";
import { type Runner, fatalRunCode, partialRun } from "../runner/runner.ts";
import { decideApproval } from "../stages/approval.ts";
import { DecisionCoordinator } from "../stages/decision-coordinator.ts";
import { readDecisionCalibration } from "../stages/decision-state.ts";
import { classifyScopedDeltaHunks } from "../stages/delta.ts";
import {
  documentationInventoryTaskCount,
  partialDocumentationInventory,
  qualifyDocumentation,
  runDocumentationInventory,
} from "../stages/documentation.ts";
import { filterFindings } from "../stages/filter.ts";
import { executePreparedFixCheck, partialFixCheck, prepareFixCheck } from "../stages/fixcheck.ts";
import {
  type GateResult,
  emptyGatePlan,
  executeGate,
  gateFiles,
  mergeGateTaskCounts,
  partialGate,
  planGate,
  gateTreatments as selectGateTreatments,
} from "../stages/gate.ts";
import { runLinkedStage } from "../stages/linked.ts";
import { type RecallClientConfig, recallClientFor, runRecallStage } from "../stages/recall.ts";
import {
  type CustomAgentReviewOptions,
  partialReview,
  planReviewRuns,
  planReviewTaskRouting,
  prefetchSecondSampleDecisions,
  prefixCacheMeasurement,
  runConfiguredReviews,
  secondSampleDecisionKey,
  secondSampleTeacherLabel,
} from "../stages/review.ts";
import { runRiskStage } from "../stages/risk.ts";
import type { OsvTransport } from "../stages/static/osv.ts";
import {
  CiStaticRunner,
  type StaticRunner,
  type StaticRunnerKind,
  hasFailedBuiltin,
  projectStaticChecks,
  runStaticStage,
  runnerFor,
} from "../stages/static.ts";
import {
  invalidVerifierLocationCounts,
  partialVerify,
  runVerifyStage,
  skipVerifyStage,
} from "../stages/verify.ts";
import { runWalkthrough } from "../stages/walkthrough.ts";
import {
  type PostedFinding,
  StateDb,
  defaultStatePath,
  parseReviewedBlobs,
  serializeReviewedBlobs,
} from "../state/db.ts";
import type {
  CacheAccounting,
  Finding,
  ModelStats,
  Reviewer,
  ReviewerSamples,
  ReviewerSkippedStats,
} from "../types.ts";
import type { VcsProvider } from "../vcs/provider.ts";
import { admittedRunner } from "./admitted-runner.ts";
import {
  coordinateFindingEquivalence,
  createEquivalenceExecution,
  freshEquivalenceEligibility,
} from "./finding-equivalence.ts";
import { planCapText } from "./local.ts";
import {
  completeLocalCache,
  documentationContributors,
  mergeDocumentation,
  persistLocalCache,
  prepareLocalCache,
  withVerifiedDocumentation,
} from "./local-cache.ts";
import { completeRun } from "./run-completion.ts";

export interface PrReviewOptions {
  number: number;
  repo?: string;
  full?: boolean;
  post?: boolean;
  dryRun?: boolean;
  debugArtifacts?: boolean;
  profile?: string | undefined;
  automatic?: boolean;
  /** Host admission hook, called once immediately before the first Runner.run dispatch. */
  onModelExecution?: (headSha: string) => void;
  /** Host dispatch fence before any review/summary POST, including model-free runs. */
  onBeforeReviewPost?: (headSha: string) => void;
  reviewerEffort?: "high";
  correctnessSamples?: 3;
  config: Config;
  configDir?: string;
  runner?: Runner;
  /** Trusted host-only delegation around the constructed runner and authoritative prepared head;
   * never select a replacement runner or substitute the host's earlier PR snapshot. */
  wrapRunner?: (runner: Runner, headSha: string) => Runner;
  context?: ContextProvider;
  /** Host-only preparation seam; injected context never triggers live graph analysis by default. */
  prepareSnapshot?: typeof prepareGitNexusSnapshot;
  /** Test-only transport; check allowlist remains config-owned. */
  osvTransport?: OsvTransport;
  staticRunner?: (kind: StaticRunnerKind) => StaticRunner;
  provider?: VcsProvider;
  state?: StateDb;
  learningStore?: LearningStore;
  recallClient?: RecallClientConfig;
  devBankId?: string;
  force?: boolean;
  fresh?: boolean;
  noCache?: boolean;
  quiet?: boolean;
  showPollTip?: boolean;
  outputFormat?: OutputFormat;
  fixPrompt?: boolean;
  prompt?: string;
  modelOverrides?: Partial<ModelStats> | undefined;
  runId?: string;
  now?: () => string;
  signal?: AbortSignal;
  preparedInput?: PreparedPrInput;
  exactChunks?: ReviewChunk[];
  decisionClient?: DecisionClient;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}
export interface PrReviewResult {
  exitCode: number;
  posted: boolean;
  /** Empty incremental scope; no review or static checks ran. */
  nothingReviewed?: boolean;
  findings: number;
  inline: number;
  overflow: number;
  runId?: string;
  plannedRuns?: number;
  maxPlannedRuns?: number;
  /** Structured admission refusal; absent for ordinary partial runs and legacy callers. */
  refusalReason?: "cost" | "size";
  text?: string;
  runStatus?: "completed" | "partial";
}

function preparedContinuity(input: PreparedPrInput) {
  let blobs_json: string | null = null;
  if (input.head_blobs) {
    try {
      blobs_json = serializeReviewedBlobs(Object.fromEntries(input.head_blobs));
    } catch {
      blobs_json = null;
    }
  }
  return { base_sha: input.base_sha, tree_sha: input.head_tree_oid ?? null, blobs_json };
}

export function effectiveMaxComments(configuredMaxComments: number, changedFileCount: number): number {
  return Math.min(100, Math.max(configuredMaxComments, changedFileCount));
}

export async function runPrReview(opts: PrReviewOptions): Promise<PrReviewResult> {
  if (!Number.isInteger(opts.number) || opts.number <= 0)
    throw new Error("PR number must be a positive integer");
  const repo = await canonicalPath(expandPath(opts.repo ?? process.cwd()));
  const outputFormat = opts.outputFormat ?? "text";
  const out = opts.stdout;
  const human = outputFormat === "text" ? (opts.stderr ?? opts.stdout) : undefined;
  const routeDiagnostics: string[] = [];
  const announceRoute = (message: string) => {
    routeDiagnostics.push(message);
    (opts.stderr ?? human ?? console.error)(message);
  };
  const cleanupWarning = (text: string) => {
    try {
      (opts.stderr ?? console.error)(text);
    } catch {
      // Cleanup diagnostics never replace cancellation or prevent later teardown.
    }
  };
  const sinkOptions = opts.now
    ? {
        runId: opts.runId ?? randomUUID(),
        now: opts.now,
        write: outputFormat === "stream-json" ? (line: string) => out?.(line) : () => undefined,
      }
    : {
        runId: opts.runId ?? randomUUID(),
        write: outputFormat === "stream-json" ? (line: string) => out?.(line) : () => undefined,
      };
  const sink = new JsonEventSink({ ...sinkOptions, warn: (message) => opts.stderr?.(message) });
  const repoKey = await remoteRepo(repo);
  const configuredRepo = await repoConfigFor(opts.config, repo);
  const runtime = await resolveRepoRuntimeConfig(opts.config, configuredRepo, repo);
  for (const diagnostic of runtime.diagnostics) human?.(diagnostic);
  const repoConfig = runtime.repo;
  const ref = { repo: repoKey, number: opts.number };
  const ownsState = !opts.state;
  const state = opts.state ?? (await StateDb.open());
  sink.setPersistence((event) => state.appendOutputEvent(event));
  let input!: PreparedPrInput;
  let prSnapshot: GitNexusSnapshotPreparation | undefined;
  let runId: string | undefined = sinkOptions.runId;
  let lifecycle: ReturnType<typeof runSignalLifecycle> | undefined;
  let activeSignal: AbortSignal | undefined;
  lifecycle = opts.signal ? undefined : runSignalLifecycle();
  activeSignal = opts.signal ?? lifecycle?.signal;
  throwIfAborted(activeSignal);
  runId = runId ?? randomUUID();
  const persistedRunId = runId;
  if (typeof state.startRun === "function")
    state.startRun({ id: runId, repo: repoKey, pr: opts.number, mode: "pr", pid: process.pid });
  let runStarted = false;
  let planned = false;
  let terminalEmitted = false;
  const pendingEvents: Parameters<JsonEventSink["emit"]>[0][] = [];
  const emit = (event: Parameters<JsonEventSink["emit"]>[0]) => {
    if (runStarted) sink.emit(event);
    else pendingEvents.push(event);
  };
  let emitStarted: ((plan?: Parameters<typeof outputPlan>[0]) => void) | undefined = () => {
    if (runStarted) return;
    sink.emit({
      type: "run.started",
      mode: "pr",
      repo: repoKey,
      profile: "unknown",
      reason: "unavailable",
      plan: {
        chunks: 0,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
    });
    runStarted = true;
    for (const event of pendingEvents.splice(0)) sink.emit(event);
  };
  // Only control flow before the first model-capable stage proves zero spend.
  const noModelAccounting = { ...aggregateRunCosts([], {}, opts.config.prices, []), cost_components: {} };
  let modelExecutionStarted = false;
  let failureStats: Parameters<StateDb["finishRun"]>[1] | undefined;
  let failureAttempts = 0;
  let failureSteps = 0;
  let prefixCache: ReturnType<typeof prefixCacheMeasurement> | undefined;
  let plannedRuns = 0;
  let cacheAccounting: CacheAccounting = {
    cache: { status: "off", reason: "not started", reused: 0, total: 0 },
    tasks_reused: 0,
    tasks_total: 0,
  };
  const zeroUsage = { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 };
  let documentationTasks = { planned: 0, completed: 0, successful: 0, failed: 0 };
  let documentation: Awaited<ReturnType<typeof runDocumentationInventory>> | undefined;
  let staticChecks = projectStaticChecks([]);
  try {
    const initialDocumentation = documentationOutput({
      enabled: opts.config.documentation.enabled,
      findings: [],
    });
    const provider = opts.provider ?? buildGithubVcsProvider(opts.config, { state, defaultRepo: repoKey });
    const current = state.getPrState(repoKey, opts.number);
    input =
      opts.preparedInput ??
      (await preparePrInput(repo, ref, provider, {
        ...(opts.full === undefined ? {} : { full: opts.full }),
        ...(opts.fresh === undefined ? {} : { fresh: opts.fresh }),
        requestedProfile: resolveProfile({
          config: opts.config,
          repo: repoConfig,
          cliProfile: opts.profile,
          automatic: opts.automatic,
          ladder: true,
        }).name,
        reviewedProfile: current?.last_reviewed_profile ?? null,
        selectionOptions: {
          reviewIgnore: opts.config.review.ignore,
          ...(repoConfig?.ignore ? { repoIgnore: repoConfig.ignore } : {}),
        },
        ...(current?.last_reviewed_sha ? { incrementalFrom: current.last_reviewed_sha } : {}),
        ...(current?.last_reviewed_base_sha ? { reviewedBaseSha: current.last_reviewed_base_sha } : {}),
        ...(current?.last_reviewed_tree ? { reviewedTreeOid: current.last_reviewed_tree } : {}),
        ...(current?.reviewed_blobs_json
          ? { reviewedBlobs: new Map(Object.entries(parseReviewedBlobs(current.reviewed_blobs_json) ?? {})) }
          : {}),
      }));
    if (opts.prompt) input = { ...input, author_instructions: opts.prompt };
    const originalForGuards = input;
    const resolvedCustomAgents = await resolveCustomAgents(repoConfig?.agents ?? [], input.cwd);
    for (const diagnostic of resolvedCustomAgents.diagnostics)
      human?.(`Custom agent ${diagnostic.name} skipped: ${diagnostic.message}`);
    const nitpicks =
      repoConfig?.nitpicks ?? (await coderabbitNitpicks(input.cwd)) ?? opts.config.review.nitpicks;
    const selection = await selectReviewInput(input, {
      reviewIgnore: opts.config.review.ignore,
      ...(repoConfig?.ignore ? { repoIgnore: repoConfig.ignore } : {}),
      ...(repoConfig?.full_hunks ? { fullHunks: repoConfig.full_hunks } : {}),
    });
    input = {
      ...input,
      ...selection.input,
      full_added_lines: filterLineMap(input.full_added_lines, selection.input.changed_files),
    };
    if (input.scope === "incremental" && input.hunks.length === 0) {
      const text =
        input.scope_reason === "unchanged rewrite" || current?.last_reviewed_sha === input.head_sha
          ? "nothing reviewed: head unchanged since last review; use --full to review again"
          : "nothing reviewed: no reviewable changes in scope; use --full to review again";
      const profile = resolveProfile({
        config: opts.config,
        repo: repoConfig,
        cliProfile: opts.profile,
        automatic: opts.automatic,
        ladder: true,
      });
      const plan = {
        chunks: 0,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        reviewRuns: 0,
      };
      const stats = toOutputStats({
        findings_n: 0,
        tokens_est: 0,
        skipped_reason: text,
        chunks_reused: 0,
        task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 },
        ...noModelAccounting,
      });
      sink.emit({
        type: "run.started",
        mode: "pr",
        repo: repoKey,
        profile: profile.name,
        reason: profile.reason,
        plan: outputPlan(plan),
        base_sha: input.base_sha,
        head_sha: input.head_sha,
        scope: input.scope,
        scope_reason: input.scope_reason,
      });
      runStarted = true;
      state.finishRun(runId, {
        status: "completed",
        profile: profile.name,
        findings_n: 0,
        planned: 0,
        completed: 0,
        successful: 0,
        failed: 0,
        tokens_est: 0,
        ...noModelAccounting,
      });
      human?.(text);
      if (outputFormat === "json")
        out?.(
          serializeFinalJson({
            ...finalOutput(runId, "pr", repoKey, opts.number, input, profile, plan, [], {}, stats, 0),
            reviewed_files: 0,
            nothing_reviewed: true,
          }),
        );
      sink.emit({ type: "run.skipped", reason: text });
      terminalEmitted = true;
      sink.emit({ type: "run.completed", stats, exit_code: 0, reviewed_files: 0, nothing_reviewed: true });
      return {
        exitCode: 0,
        posted: false,
        findings: 0,
        inline: 0,
        overflow: 0,
        text,
        runId,
        nothingReviewed: true,
      };
    }
    const memory = await buildMemoryProvider(opts.config, repoKey, repo, repoConfig, {
      ...(opts.learningStore ? { learningStore: opts.learningStore } : {}),
      state,
    });
    const learnings = await memory.listLearnings(repoKey);
    const resolvedRules = await matchRulesWithDiagnostics(
      input.cwd,
      input.changed_files,
      opts.config.review.doc_inline_tokens,
      { baseSha: input.base_sha, agentsMdRules: opts.config.review.agents_md_rules },
    );
    const rules = resolvedRules.rules;
    const ruleTextFor = (finding: Finding) =>
      rules.get(finding.file)?.find((rule) => rule.rule_id === finding.rule_id)?.instructions;
    const trivial = await detectTrivialChange(originalForGuards, {
      mode: "pr",
      baseSha: originalForGuards.base_sha,
      headSha: originalForGuards.head_sha,
    });
    // Only skip graph preparation when unavoidable fresh work already exceeds admission.
    // Gate routing, cache reuse, and risk-dependent quick/triage profiles remain authoritative later.
    const graphIndependentProfile = resolveProfile({
      config: opts.config,
      repo: repoConfig,
      cliProfile: opts.profile,
      explicitReviewOverrides: opts.config.review_explicit_overrides,
      input: originalForGuards,
      automatic: opts.automatic,
      securityFiles: input.changed_files,
      ladder: true,
    });
    const mandatoryFreshReview =
      !trivial.reason &&
      !!(opts.fresh || opts.noCache) &&
      opts.config.review.gate === "off" &&
      opts.config.decisions.gate.mode === "off" &&
      (!!opts.profile || !["quick", "triage"].includes(graphIndependentProfile.name)) &&
      graphIndependentProfile.reviewers.includes("correctness") &&
      graphIndependentProfile.samples.correctness > 0 &&
      input.hunks.some((hunk) => selection.classifications[hunk.file] === "source");
    const graphIndependentGuard = mandatoryFreshReview
      ? selectCostGuard({
          force: opts.force ?? false,
          planned:
            1 +
            postReviewRunCount({
              verify: graphIndependentProfile.verify,
              freshReviewRuns: 1,
              findings: 1,
            }),
          maxPlannedRuns: opts.config.review.max_planned_runs,
          estimatedCost: 0,
        })
      : undefined;
    if (opts.config.context.provider === "gitnexus") {
      const snapshotIsolation =
        input.hunks.length > 0 && !graphIndependentGuard && (!trivial.reason || opts.force);
      if (snapshotIsolation && (opts.context || opts.runner))
        throw new Error(
          "GitNexus PR snapshot isolation does not support injected context or runner overrides",
        );
      prSnapshot = {
        status: "not-applicable",
        reason: graphIndependentGuard ? "graph-independent admission refusal" : "empty or trivial scope",
      };
      if (snapshotIsolation) {
        try {
          prSnapshot = await (opts.prepareSnapshot ?? prepareGitNexusSnapshot)(input, {
            ...(activeSignal ? { signal: activeSignal } : {}),
            onCleanupWarning: (note) => cleanupWarning(`GitNexus snapshot cleanup: ${note}`),
            onProgress: ({ phase, percent, completed, total, elapsedMs }) => {
              if (!opts.quiet)
                cleanupWarning(
                  `GitNexus snapshot: ${phase} ${percent}%${completed === undefined ? "" : ` (${completed}/${total})`} · ${Math.floor(elapsedMs / 1000)}s`,
                );
            },
            onDiagnostics: (diagnostics) =>
              cleanupWarning(`GitNexus snapshot preparation: ${JSON.stringify(diagnostics)}`),
          });
        } catch (error) {
          throwIfAborted(activeSignal);
          if (isAbort(error, activeSignal)) throw error;
          prSnapshot = {
            status: "unavailable",
            code: "preparation_failed",
            detail: "snapshot preparation failed",
          };
        }
        throwIfAborted(activeSignal);
      }
      if (prSnapshot.status === "unavailable")
        announceRoute(
          `GitNexus snapshot unavailable (${bound(prSnapshot.code)}): ${bound(prSnapshot.detail)}`,
        );
    }
    const context =
      opts.context ??
      buildContextProvider(opts.config, {
        ...(prSnapshot ? { prSnapshot } : {}),
        ...(activeSignal ? { signal: activeSignal } : {}),
      });
    const trustedGitNexus = prSnapshot?.status === "ready" ? { binding: prSnapshot.binding } : undefined;
    const baseRunner =
      opts.runner ??
      createRunner(
        opts.config,
        {
          ignore: effectiveReviewIgnore({
            reviewIgnore: opts.config.review.ignore,
            ...(repoConfig?.ignore ? { repoIgnore: repoConfig.ignore } : {}),
          }),
          ...(trustedGitNexus ? { gitnexus: trustedGitNexus } : {}),
        },
        human,
      );
    // Admission decorators stay outside attempt accounting: budget/dispatch fences
    // must succeed before either the attempt hook or the underlying Runner runs.
    const executionRunner = admittedRunner(baseRunner, () => {
      opts.onModelExecution?.(input.head_sha);
      modelExecutionStarted = true;
    });
    const runner = opts.wrapRunner ? opts.wrapRunner(executionRunner, input.head_sha) : executionRunner;
    const signatureFor = async (model: string, agent: string) => {
      const digest = await runner.signature?.(model, agent);
      return digest
        ? { backend: "direct" as const, digest }
        : { backend: "direct" as const, digest: null, reason: "direct signature unavailable" };
    };
    const executionSignatureFor = async (model: string, agent: string) => {
      if (!runner.executionSignature) return signatureFor(model, agent);
      return { backend: "direct" as const, digest: await runner.executionSignature(model, agent) };
    };
    const models = resolveEffectiveModels(opts.config, opts.modelOverrides);
    const progress = outputFormat === "text" ? (opts.stderr ?? opts.stdout) : undefined;
    const staticRunner =
      opts.staticRunner ??
      ((kind: StaticRunnerKind) => (kind === "ci" ? new CiStaticRunner(provider, repoKey) : runnerFor(kind)));
    const emptyRisk = { report: { entries: [], summary: "", status: "ok" as const }, findings: [] };
    const emptyProfile = resolveProfile({
      config: opts.config,
      repo: repoConfig,
      cliProfile: opts.profile,
      risk: emptyRisk.report,
      explicitReviewOverrides: opts.config.review_explicit_overrides,
      input: originalForGuards,
      automatic: opts.automatic,
      securityFiles: input.changed_files,
      ladder: true,
    });
    const promptLearnings = await memory.matchLearnings(repoKey, input.changed_files);
    stage(progress, opts, "risk", "start");
    const risk = trivial.reason
      ? emptyRisk
      : await runRiskStage(input, context, { classifications: selection.classifications });
    throwIfAborted(activeSignal);
    stage(progress, opts, "risk", "end");
    const linked = repoConfig?.linked ?? [];
    const linkedEvidence =
      !trivial.reason && linked.length > 0
        ? await runLinkedStage(input, context, linked, activeSignal)
        : undefined;
    for (const diagnostic of linkedEvidence?.diagnostics ?? []) human?.(`Linked: ${diagnostic}`);
    const resolvedProfile = resolveProfile({
      config: opts.config,
      repo: repoConfig,
      cliProfile: opts.profile,
      risk: risk.report,
      provider: context.name,
      explicitReviewOverrides: opts.config.review_explicit_overrides,
      input: originalForGuards,
      automatic: opts.automatic,
      securityFiles: input.changed_files,
      ladder: true,
    });
    const profile = {
      ...resolvedProfile,
      samples_explicit: resolvedProfile.samples_explicit || opts.correctnessSamples !== undefined,
      samples: {
        ...resolvedProfile.samples,
        ...(opts.correctnessSamples ? { correctness: opts.correctnessSamples } : {}),
      },
    };
    const lastReviewedSha = current?.last_reviewed_sha;
    const openFindings = lastReviewedSha ? state.listOpenFindings(repoKey, opts.number) : [];
    const ruleByFingerprint = new Map(openFindings.map((finding) => [finding.fingerprint, finding.rule_id]));
    const expectedBotLogin =
      opts.config.github.auth === "app" ? await provider.currentUser().catch(() => undefined) : undefined;
    const fixCheckOptions =
      lastReviewedSha && profile.verify
        ? {
            repoPath: input.cwd,
            repo: repoKey,
            prNumber: opts.number,
            oldSha: lastReviewedSha,
            newSha: input.head_sha,
            provider,
            ref,
            state,
            openFindings,
            ...(input.head_blobs ? { currentHeadBlobs: input.head_blobs } : {}),
            ...(opts.fresh ? { fresh: true } : {}),
            runner,
            model: models.verifier as string,
            expectedBotLogin,
            memory,
            ...(activeSignal ? { signal: activeSignal } : {}),
            ...(telemetry(sink) ? { telemetry: telemetry(sink) } : {}),
          }
        : undefined;
    const preparedFixCheck = fixCheckOptions
      ? await prepareFixCheck({ ...fixCheckOptions, shouldApplyEffects: false })
      : undefined;
    const delta =
      opts.config.review.delta_classes && input.scope === "incremental"
        ? classifyScopedDeltaHunks(
            input.hunks,
            input.delta_hunks ?? input.hunks,
            preparedFixCheck?.candidates ?? [],
            input.delta_unverifiable_files,
          )
        : undefined;
    if (delta) input = { ...input, hunks: delta.hunks };
    const fixDocumentationContributors = preparedFixCheck?.contributors ?? [];
    const fixInventoryRuns = profile.verify
      ? documentationInventoryTaskCount(fixDocumentationContributors)
      : 0;
    const plannedFixChecks = preparedFixCheck?.batches.length ?? 0;
    const documentationProvider = profile.verify
      ? new Context7DocumentationProvider({
          enabled: opts.config.documentation.enabled,
          ...(process.env.CONTEXT7_API_KEY ? { apiKey: process.env.CONTEXT7_API_KEY } : {}),
          ...(activeSignal ? { signal: activeSignal } : {}),
        })
      : undefined;
    const scopedPaths =
      input.scope === "incremental"
        ? new Set(input.scoped_files ?? input.hunks.map((hunk) => hunk.file))
        : undefined;
    // Keep whole-PR metadata above, but never schedule unchanged prior paths as hunkless work.
    const schedulingPaths = scopedPaths
      ? new Set([...scopedPaths, ...input.hunks.map((hunk) => hunk.file)])
      : undefined;
    const schedulingInput = schedulingPaths
      ? { ...input, changed_files: input.changed_files.filter((file) => schedulingPaths.has(file)) }
      : input;
    const sourceFiles = new Set(
      input.changed_files.filter(
        (file) => selection.classifications[file] === "source" && (!scopedPaths || scopedPaths.has(file)),
      ),
    );
    const size = reviewInputSize({
      changed_files: [...sourceFiles],
      hunks: input.hunks.filter((hunk) => sourceFiles.has(hunk.file)),
    });
    const singleSampleCorrectness =
      size.files > profile.chunk_max_files || size.diffLines > profile.chunk_max_lines;
    const gateOpenFindings = state.listOpenFindings(repoKey, opts.number);
    const decisionEnabled =
      opts.config.decisions.backend !== "off" &&
      (opts.config.decisions.gate.mode !== "off" ||
        opts.config.decisions.second_sample.mode !== "off" ||
        opts.config.decisions.verify_prefilter.mode !== "off");
    let decisionClient: DecisionClient | null | undefined = opts.decisionClient;
    if (decisionEnabled && !decisionClient)
      try {
        decisionClient = createDecisionClient(opts.config.decisions, { ...(human ? { warn: human } : {}) });
      } catch {
        human?.("decision backend unavailable");
      }
    const decision = decisionEnabled
      ? new DecisionCoordinator({
          client: decisionClient ?? null,
          config: opts.config.decisions,
          calibration: await readDecisionCalibration(opts.configDir ?? defaultConfigDir()),
          recorder: state,
          repo: repoKey,
          runId: persistedRunId,
          ...(human ? { warn: human } : {}),
        })
      : undefined;
    const activeReviewers = profile.reviewers.map((source) => ({
      source,
      model: modelForReviewer(source, models, profile, opts.modelOverrides ?? {}),
      variant: opts.reviewerEffort ?? opts.config.review.reviewer_effort[source],
      required: source === "correctness",
    }));
    const reviewRouting = {
      reviewTests: profile.review_tests ?? "cheap",
      correctnessTestsModel:
        profile.correctness_model === "correctness_tests"
          ? modelForReviewer("correctness", models, profile, opts.modelOverrides ?? {})
          : (models.correctness_tests as string),
      singleSampleCorrectness,
      largePr: singleSampleCorrectness,
      secondSample: opts.config.review.second_sample,
      risk: trivial.reason ? undefined : risk.report,
      securityPaths: matchingSecurityPaths(repoConfig?.security_paths ?? [], input.changed_files),
      securityMode: opts.config.review.security_mode,
    };
    const gateEnabled = opts.config.review.gate !== "off" || opts.config.decisions.gate.mode !== "off";
    const gateModel = (models.gate ?? models.classifier) as string;
    const usesCorrectnessTestsModel =
      activeReviewers.some(({ source }) => source === "correctness") &&
      (reviewRouting.reviewTests === "cheap" || opts.config.review.gate !== "off");
    const reviewNeedsModels = !trivial.reason || opts.force;
    // Admission and signature validation must describe the same executable work.
    const requiredModelRoutes = reviewNeedsModels
      ? [
          ...activeReviewers.map(({ model }) => [model, "reviewer"] as const),
          ...(usesCorrectnessTestsModel ? [[reviewRouting.correctnessTestsModel, "reviewer"] as const] : []),
          ...(profile.verify || opts.config.review.walkthrough
            ? [[models.verifier as string, "verifier"] as const]
            : []),
          ...(profile.verify ? [[models.verifier as string, "fix-verifier"] as const] : []),
          ...(opts.config.review.gate !== "off" ? [[gateModel, "gate"] as const] : []),
        ]
      : [
          ...(fixInventoryRuns > 0 ? [[models.verifier as string, "verifier"] as const] : []),
          ...(plannedFixChecks > 0 ? [[models.verifier as string, "fix-verifier"] as const] : []),
        ];
    if (reviewNeedsModels || plannedFixChecks > 0 || fixInventoryRuns > 0) {
      try {
        const admissionModels = [
          ...requiredModelRoutes.map(([model]) => model),
          ...(reviewNeedsModels && resolvedCustomAgents.agents.length ? [models.guidelines as string] : []),
        ];
        if (runner.freezeRoutes) await runner.freezeRoutes(admissionModels, announceRoute, activeSignal);
        else
          await preflightCodexModels(
            opts.config,
            admissionModels,
            { kind: "owner-local" },
            { ...(activeSignal ? { signal: activeSignal } : {}) },
          );
      } catch (error) {
        // Deferral remains model-free, but deterministic checks are still useful.
        const results = await runStaticStage(repoConfig?.static ?? [], input, staticRunner, {
          checks: opts.config.checks,
          builtinInput: originalForGuards,
          ...(opts.osvTransport ? { osvTransport: opts.osvTransport } : {}),
          ...(activeSignal ? { signal: activeSignal } : {}),
        });
        staticChecks = projectStaticChecks(results);
        throw error;
      }
    }
    await validateDirectSignatures(runner, requiredModelRoutes);
    const gateSignature =
      opts.config.review.gate === "off" ? null : ((await runner.signature?.(gateModel, "gate")) ?? null);
    const gatePlan = gateEnabled
      ? await planGate({
          mode: opts.config.review.gate,
          profile: profile.name,
          force: opts.force ?? false,
          repo: repoKey,
          model: gateModel,
          store: state,
          available: opts.config.review.gate === "off" || gateSignature !== null,
          engineSignature: gateSignature,
          ...(decision ? { decision, decisionThreshold: opts.config.decisions.gate.threshold } : {}),
          ...(activeSignal ? { signal: activeSignal } : {}),
          files:
            !opts.force && trivial.reason
              ? []
              : gateFiles({
                  paths: [...new Set(input.hunks.map((hunk) => hunk.file))],
                  hunks: input.hunks,
                  classifications: selection.classifications,
                  ...(input.head_blobs ? { blobs: input.head_blobs } : {}),
                  risk: risk.report.entries,
                  rules,
                  openFindingPaths: new Set(gateOpenFindings.map((finding) => finding.file)),
                  securityPaths: matchingSecurityPaths(repoConfig?.security_paths ?? [], input.changed_files),
                  newFiles: new Set(
                    input.prepared_changes
                      ?.flatMap((change) => (change.status === "added" ? [change.newPath] : []))
                      .filter((path): path is string => !!path) ?? [],
                  ),
                }),
        })
      : emptyGatePlan();
    let gate: GateResult = gatePlan;
    const gateAttempts = () => gate.task_counts.completed;
    const gateSteps = () => gate.usage.turns;
    const persistGate = () =>
      state.replaceGateRunDecisions(
        persistedRunId,
        gate.verdicts.map(({ path, blob_id, treatment, reason, source }) => ({
          path,
          blob: blob_id || null,
          treatment,
          reason,
          source,
        })),
      );
    persistGate();
    let gateTreatments = selectGateTreatments(gate.verdicts, opts.config.review.gate === "on");
    let gateActive = gateTreatments.size > 0;
    let scheduledChunks =
      opts.exactChunks ??
      (await enrichCallerContext(
        input,
        chunkReviewInput(
          schedulingInput,
          rules,
          { maxFiles: profile.chunk_max_files, maxDiffLines: profile.chunk_max_lines },
          await loadReviewedSources(input, activeSignal),
          gateActive ? gateTreatments : undefined,
          delta?.treatments,
        ),
        activeSignal,
        { provider: context, enabled: opts.config.review.caller_evidence },
      ));
    let chunks = scheduledChunks.length;
    const customAgents: CustomAgentReviewOptions | undefined = resolvedCustomAgents.agents.length
      ? {
          agents: resolvedCustomAgents.agents,
          reviewer: {
            source: "guidelines",
            model: modelForReviewer("guidelines", models, profile, opts.modelOverrides ?? {}),
            variant: opts.reviewerEffort ?? opts.config.review.reviewer_effort.guidelines,
          },
        }
      : undefined;
    let documentationByChunk =
      profile.reviewers.includes("guidelines") && input.prepared_changes && input.base_tree_reader
        ? await prepareChunkDocumentation({
            chunks: scheduledChunks,
            base_sha: input.base_sha,
            changes: input.prepared_changes,
            reader: input.base_tree_reader,
            ...(activeSignal ? { signal: activeSignal } : {}),
          })
        : new Map();
    const secondSampleDecisions = await prefetchSecondSampleDecisions(
      decision,
      { chunks: scheduledChunks, reviewers: activeReviewers, rules, profile, ...reviewRouting },
      activeSignal,
    );
    const usedSecondSampleRows = new Set<string>();
    let routingPlan = planReviewTaskRouting({
      chunks: scheduledChunks,
      reviewers: activeReviewers,
      rules,
      learnings: promptLearnings,
      documentationByChunk,
      profile,
      ...reviewRouting,
      secondSampleDecisions,
      secondSampleThreshold: opts.config.decisions.second_sample.threshold,
      ...(customAgents ? { customAgents } : {}),
    });
    let reviewPlan = planReviewRuns(
      input,
      rules,
      activeReviewers,
      { learnings: promptLearnings },
      {
        profile,
        exactChunks: scheduledChunks,
        routingPlan,
        documentationByChunk,
        ...(customAgents ? { customAgents } : {}),
      },
    );
    reviewPlan = { ...reviewPlan, reviewRuns: reviewPlan.reviewRuns + gate.planned };
    state.updateRunPlan(runId, {
      planned: reviewPlan.reviewRuns,
      profile: profile.name,
      chunks: reviewPlan.chunks,
      samples: routingPlan.runnableRuns,
      models,
    });
    const guardTasks = !opts.force && trivial.reason ? [] : routingPlan.runnable;
    if (guardTasks.length === 0 && !opts.force && trivial.reason)
      reviewPlan = { ...reviewPlan, reviewRuns: 0 };
    let rerun: OutputRerun = { chunks: [] };
    const rerunRefs = new Map<string, ChunkRerunManifestV3>();
    let recordedInputRef: string | undefined;
    const clearRerunReferences = () => {
      recordedInputRef = undefined;
      rerunRefs.clear();
    };
    try {
      throwIfAborted(activeSignal);
      const recorded = buildRecordedRunInput(scheduledChunks.map((chunk) => ({ ...chunk, repo: repoKey })));
      state.putRunInput(runId ?? sinkOptions.runId, recorded);
      const input_ref = recordedRunInputRef(recorded);
      rerun = {
        chunks: scheduledChunks.map(({ chunk }) => ({
          version: 3 as const,
          input_ref,
          chunk_id: chunk.id,
          digest: rerunManifestV3Digest(input_ref, chunk.id),
        })),
      };
      recordedInputRef = input_ref;
      for (const ref of rerun.chunks) if ("chunk_id" in ref) rerunRefs.set(ref.chunk_id, ref);
    } catch (error) {
      if (isAbort(error, activeSignal)) throw error;
      clearRerunReferences();
      const detail = message(error);
      const unavailable =
        detail === "unsafe"
          ? "unsafe-input"
          : detail === "too_large"
            ? "too-large"
            : detail === "capture_failed"
              ? "capture-failed"
              : detail === "unsupported"
                ? "not-recorded"
                : "storage-unavailable";
      rerun = { chunks: [{ unavailable }] };
    }
    plannedRuns = reviewPlan.reviewRuns;
    emitStarted = (plan = reviewPlan) => {
      if (runStarted) return;
      let started: Extract<OutputEvent, { type: "run.started" }> = {
        type: "run.started",
        mode: "pr",
        repo: repoKey,
        profile: profile.name,
        reason: profile.reason,
        plan: outputPlan(plan),
        base_sha: input.base_sha,
        head_sha: input.head_sha,
        scope: input.scope,
        scope_reason: input.scope_reason,
        rerun,
        ts: opts.now?.() ?? new Date().toISOString(),
        run_id: runId ?? sinkOptions.runId,
      };
      if (outputEventSize(started) > MAX_OUTPUT_EVENT_BYTES) {
        clearRerunReferences();
        rerun = { chunks: [{ unavailable: "too-large" }] };
        started = { ...started, rerun };
      }
      sink.emit(started);
      runStarted = true;
      for (const event of pendingEvents.splice(0)) sink.emit(event);
    };
    planned = true;
    emit({ type: "documentation.updated", documentation: initialDocumentation });
    throwIfAborted(activeSignal);
    stage(progress, opts, "static", "start");
    const staticResults = await runStaticStage(repoConfig?.static ?? [], input, staticRunner, {
      checks: opts.config.checks,
      builtinInput: originalForGuards,
      ...(opts.osvTransport ? { osvTransport: opts.osvTransport } : {}),
      ...(activeSignal ? { signal: activeSignal } : {}),
    });
    staticChecks = projectStaticChecks(staticResults);
    throwIfAborted(activeSignal);
    stage(progress, opts, "static", "end");
    emit({ type: "stage.completed", stage: "static" });
    const diagnostics = [
      ...new Set([
        ...runtime.diagnostics,
        ...routeDiagnostics,
        ...selection.diagnostics,
        ...trivial.diagnostics,
        ...resolvedRules.diagnostics,
      ]),
    ];
    const staticFindings = staticResults.flatMap((result) => result.findings);
    const staticPending = staticResults.some(
      (result) =>
        result.status === "pending" &&
        repoConfig?.static.some((tool) => tool.runner === "ci" && tool.name === result.tool),
    );
    const shouldPost = !opts.dryRun && (opts.post === true || (await repoConfigPost(opts.config, repo)));
    const footerApp =
      opts.config.github.auth === "app"
        ? await new GitHubAppAuth({
            appId: opts.config.github.app_id ?? 0,
            privateKeyPath: opts.config.github.private_key_path,
            installations: opts.config.github.installations,
            state,
          })
            .appIdentity()
            .catch(() => undefined)
        : undefined;
    stage(progress, opts, "recall", "start");
    const recallClient =
      opts.recallClient !== undefined
        ? opts.recallClient
        : recallClientFor(opts.config, repoKey, opts.devBankId);
    const recall = await runRecallStage(input, rules, recallClient, repoKey, buildTuiHitFilter(state));
    throwIfAborted(activeSignal);
    stage(progress, opts, "recall", "end");
    for (const name of ["risk", "recall"] as const) emit({ type: "stage.completed", stage: name });
    logRecall(recall, human);
    human?.(selectionText(selection.excluded, diagnostics));
    const emitHumanPlan = (runnable: readonly { reviewer: string }[], reviewers = reviewPlan.reviewers) =>
      human?.(
        planText(
          profile.name,
          profile.reason,
          { ...reviewPlan, runnable, reviewers },
          {
            kind: input.scope,
            reason: input.scope_reason,
            scopedFiles: new Set(input.hunks.map((hunk) => hunk.file)).size,
            totalFiles: input.changed_files.length,
          },
          planCapText(input, scheduledChunks, profile, selection.classifications),
          profile.verify,
        ),
      );
    const qmd = opts.config.context.qmd
      ? await qmdEvidence(input, {
          ...(human ? { warn: human } : {}),
          ...(activeSignal ? { signal: activeSignal } : {}),
        })
      : undefined;
    throwIfAborted(activeSignal);
    const packContext = {
      risk: risk.report,
      staticResults,
      learnings: promptLearnings,
      toolHints: context.toolHints(),
      ...(opts.config.review.caller_evidence
        ? { evidenceReadBudget: opts.config.review.evidence_read_budget }
        : {}),
      classifications: selection.classifications,
      full_hunks: selection.full_hunks,
      ...(recall ? { recall } : {}),
      ...(linkedEvidence ? { linked: linkedEvidence } : {}),
      ...(qmd ? { qmd } : {}),
    };
    const preGateReusableTasks = guardTasks;
    const preGateFreshReviewRuns = preGateReusableTasks.length;
    const postReviewFloor = postReviewRunCount({
      verify: profile.verify,
      freshReviewRuns: preGateFreshReviewRuns,
      findings: 1,
      walkthrough: opts.config.review.walkthrough,
    });
    const plannedChargeable =
      gate.planned + preGateFreshReviewRuns + postReviewFloor + fixInventoryRuns + plannedFixChecks;
    const preGatePlanned = opts.noCache || opts.fresh ? plannedChargeable : gate.planned;
    cacheAccounting = {
      cache: {
        status: "off",
        reason: "pending gate routing",
        reused: 0,
        total: new Set(preGateReusableTasks.map((task) => task.chunk_id)).size,
      },
      tasks_reused: 0,
      tasks_total: preGateReusableTasks.length,
    };
    const tip = opts.showPollTip === false ? undefined : plannedPollTip(reviewPlan.chunks);
    if (tip) human?.(tip);
    const maxCost = opts.config.review.max_cost_usd;
    state.updateRunPlan(runId, {
      planned: plannedChargeable,
      profile: profile.name,
      chunks: reviewPlan.chunks,
      samples: routingPlan.runnableRuns,
      models,
    });
    const gateEstimate =
      gate.planned === 0
        ? 0
        : (estimatedMeteredReviewCost(state, runner, {
            repo: repoKey,
            prices: opts.config.prices,
            reviewers: [
              {
                reviewer: "gate",
                model: (models.gate ?? models.classifier) as string,
                instances: gate.planned,
              },
            ],
          }) ?? 0);
    const guard = selectCostGuard({
      force: opts.force ?? false,
      planned: preGatePlanned,
      maxPlannedRuns: opts.config.review.max_planned_runs,
      estimatedCost: gateEstimate,
      ...(maxCost === undefined ? {} : { maxCost }),
    });
    if (guard) {
      emitHumanPlan(guardTasks);
      const taskCounts = { planned: preGatePlanned, completed: 0, successful: 0, failed: 0 };
      const stats = {
        ...noModelAccounting,
        ...taskCounts,
        task_counts: taskCounts,
        tokens_est: 0,
        chunks_reused: cacheAccounting.cache.reused,
        cached_input_tokens: 0,
        ...cacheAccounting,
        findings_n: 0,
        attempts: 0,
        steps: 0,
        refusal: {
          planned: preGatePlanned,
          max: opts.config.review.max_planned_runs,
          reason: guard.reason,
        },
        models,
        static_checks: staticChecks,
      };
      const approval = decideApproval({ mode: opts.config.github.approve, status: "refused", findings: [] });
      const outputStats = { ...stats, ...(approval ? { approval } : {}) };
      state.updateRunPlan(runId, {
        planned: preGatePlanned,
        profile: profile.name,
        chunks: reviewPlan.chunks,
        samples: routingPlan.runnableRuns,
        models,
      });
      state.finishRun(runId, {
        ...noModelAccounting,
        ...taskCounts,
        tokens_est: 0,
        cached_input_tokens: 0,
        ...cacheAccounting,
        chunks_reused: cacheAccounting.cache.reused,
        findings_n: 0,
        profile: profile.name,
        models,
        fix_checks: 0,
        skipped: { refusal: { reason: guard.reason } } as ReviewerSkippedStats,
        status: "refused",
        planned: preGatePlanned,
      });
      const final = finalOutput(
        runId ?? sinkOptions.runId,
        "pr",
        repoKey,
        opts.number,
        input,
        profile,
        reviewPlan,
        [],
        {},
        outputStats,
        2,
        initialDocumentation,
      );
      if (outputFormat === "json") out?.(serializeFinalJson(final));
      emitStarted(reviewPlan);
      terminalEmitted = true;
      sink?.emit({ type: "run.completed", stats: toOutputStats(outputStats), exit_code: 2 });
      return {
        exitCode: 2,
        posted: false,
        findings: 0,
        inline: 0,
        overflow: 0,
        plannedRuns: preGatePlanned,
        maxPlannedRuns: opts.config.review.max_planned_runs,
        refusalReason: guard.reason,
        text: guard.text,
        runId,
      };
    }
    gate = await executeGate(gatePlan, {
      repo: repoKey,
      cwd: input.cwd,
      model: (models.gate ?? models.classifier) as string,
      runner,
      store: state,
      ...(activeSignal ? { signal: activeSignal } : {}),
      ...(decision ? { decision } : {}),
      onBatchComplete: (event) => {
        if (!opts.quiet)
          progress?.(`gate ${event.index}/${event.total} ${event.failed ? "failed" : "completed"}`);
        emit({
          type: "task.completed",
          reviewer: "verifier",
          chunk: event.index,
          chunk_id: "gate",
          task_id: event.task_id,
          failed: event.failed,
          ...(event.failure ? { failure: event.failure } : {}),
          sample: 1,
          duration_ms: 0,
          findings_n: 0,
          completed: event.index,
          total: event.total,
          usage: event.usage,
          ...toOutputStageCost(
            {
              name: "gate",
              model: (models.gate ?? models.classifier) as string,
              usage: event.usage,
              attempts: 1,
              usageComplete: event.usageComplete,
              attempt_costs: event.attempt_costs,
            },
            opts.config.prices,
          ),
          tokens_est: event.tokens_est,
          remaining_est_ms: 0,
          model: (models.gate ?? models.classifier) as string,
          classification: "gate",
        });
      },
    }).catch((error: unknown) => {
      const partial = partialGate(error);
      if (partial) {
        gate = partial;
        const accounting = aggregateRunCosts([], models, opts.config.prices, [
          {
            name: "gate",
            model: (models.gate ?? models.classifier) as string,
            usage: partial.usage,
            attempts: partial.task_counts.completed,
            usageComplete: partial.usageComplete,
            attempt_costs: partial.attempt_costs,
            ...(partial.cost_reported === undefined ? {} : { costReported: partial.cost_reported }),
          },
        ]);
        failureStats = {
          ...partial.task_counts,
          ...accounting,
          tokens_est: partial.tokens_est,
          ...(accounting.cache_detail_complete === false
            ? {}
            : { cached_input_tokens: accounting.tokens_cache_read }),
          models,
        };
        failureAttempts = partial.task_counts.completed;
        failureSteps = partial.usage.turns;
      }
      throw error;
    });
    persistGate();
    diagnostics.push(...gate.diagnostics);
    const gateAccounting = aggregateRunCosts(
      [],
      models,
      opts.config.prices,
      gate.planned
        ? [
            {
              name: "gate",
              model: (models.gate ?? models.classifier) as string,
              usage: gate.usage,
              attempts: gate.task_counts.completed,
              usageComplete: gate.usageComplete,
              attempt_costs: gate.attempt_costs,
              ...(gate.cost_reported === undefined ? {} : { costReported: gate.cost_reported }),
            },
          ]
        : [],
    );
    failureStats = {
      ...gateAccounting,
      ...gate.task_counts,
      tokens_est: gate.tokens_est,
      ...(gateAccounting.cache_detail_complete === false
        ? {}
        : { cached_input_tokens: gateAccounting.tokens_cache_read }),
      models,
    };
    failureAttempts = gateAttempts();
    failureSteps = gateSteps();
    gateTreatments = selectGateTreatments(gate.verdicts, opts.config.review.gate === "on");
    gateActive = gateTreatments.size > 0;
    if (gateActive) {
      const treatments = gateTreatments;
      scheduledChunks =
        opts.exactChunks ??
        (await enrichCallerContext(
          input,
          chunkReviewInput(
            schedulingInput,
            rules,
            { maxFiles: profile.chunk_max_files, maxDiffLines: profile.chunk_max_lines },
            await loadReviewedSources(input, activeSignal),
            treatments,
            delta?.treatments,
          ),
          activeSignal,
          { provider: context, enabled: opts.config.review.caller_evidence },
        ));
      documentationByChunk =
        profile.reviewers.includes("guidelines") && input.prepared_changes && input.base_tree_reader
          ? await prepareChunkDocumentation({
              chunks: scheduledChunks,
              base_sha: input.base_sha,
              changes: input.prepared_changes,
              reader: input.base_tree_reader,
              ...(activeSignal ? { signal: activeSignal } : {}),
            })
          : new Map();
      await prefetchSecondSampleDecisions(
        decision,
        { chunks: scheduledChunks, reviewers: activeReviewers, rules, profile, ...reviewRouting },
        activeSignal,
        secondSampleDecisions,
      );
    }
    if (recordedInputRef) {
      try {
        const rebuilt = buildRecordedRunInput(scheduledChunks.map((chunk) => ({ ...chunk, repo: repoKey })));
        // run.started and run_inputs are immutable; mismatches fail closed without stale rerun attribution.
        // Post-gate re-recording requires a separately specified lifecycle/schema change.
        if (recordedRunInputRef(rebuilt) !== recordedInputRef) {
          clearRerunReferences();
          rerun = { chunks: [{ unavailable: "not-recorded" }] };
        }
      } catch {
        clearRerunReferences();
        rerun = { chunks: [{ unavailable: "not-recorded" }] };
      }
    }
    routingPlan = planReviewTaskRouting({
      chunks: scheduledChunks,
      reviewers: activeReviewers,
      rules,
      learnings: promptLearnings,
      documentationByChunk,
      profile,
      ...reviewRouting,
      secondSampleDecisions,
      secondSampleThreshold: opts.config.decisions.second_sample.threshold,
      onSecondSampleUsed: (rowId) => {
        if (rowId) usedSecondSampleRows.add(rowId);
        decision?.markUsed(rowId);
      },
      ...(customAgents ? { customAgents } : {}),
    });
    reviewPlan = planReviewRuns(
      input,
      rules,
      activeReviewers,
      { learnings: promptLearnings },
      {
        profile,
        exactChunks: scheduledChunks,
        routingPlan,
        documentationByChunk,
        ...(customAgents ? { customAgents } : {}),
      },
    );
    reviewPlan = { ...reviewPlan, reviewRuns: reviewPlan.reviewRuns + gate.planned };
    chunks = scheduledChunks.length;
    if (!opts.force && trivial.reason) {
      reviewPlan = { ...reviewPlan, chunks: 0, reviewRuns: 0 };
      chunks = 0;
    }
    const reusableTasks = !opts.force && trivial.reason ? [] : routingPlan.runnable;
    emitHumanPlan(reusableTasks, reusableTasks.length ? reviewPlan.reviewers : []);
    const cacheRoutingPlan = reusableTasks.length === 0 ? { ...routingPlan, runnable: [] } : routingPlan;
    const cachePlan = await prepareLocalCache({
      input,
      ...(prSnapshot
        ? {
            graphContextIdentity:
              prSnapshot.status === "ready"
                ? prSnapshot.binding.cacheIdentity
                : `gitnexus-pr-snapshot-v1:${prSnapshot.status}`,
          }
        : {}),
      repoKey,
      chunks: scheduledChunks,
      reviewers: activeReviewers,
      rules,
      context: packContext,
      ...(customAgents ? { customAgents: customAgents.agents } : {}),
      documentationByChunk,
      profile,
      profileName: profile.name,
      state,
      ...(opts.noCache ? { noCache: true } : {}),
      ...(opts.fresh ? { fresh: true } : {}),
      verifierModel: models.verifier as string,
      verifierEffort: profile.verifier_effort,
      verifierEnabled: profile.verify,
      routingPlan: cacheRoutingPlan,
      signatureFor,
      ...(activeSignal ? { signal: activeSignal } : {}),
    });
    const plannedCacheAccounting = cachePlan.accounting;
    const reusedTaskIds = new Set(cachePlan.reusedTasks.map((task) => task.task_index));
    const freshReviewRuns = reusableTasks.filter((task) => !reusedTaskIds.has(task.task_index)).length;
    const finalPostReviewFloor = postReviewRunCount({
      verify: profile.verify,
      freshReviewRuns,
      findings: 1,
      walkthrough: opts.config.review.walkthrough,
    });
    const finalVerifierTasks = finalPostReviewFloor + fixInventoryRuns + plannedFixChecks;
    const finalPlannedChargeable =
      gate.planned + freshReviewRuns + finalPostReviewFloor + fixInventoryRuns + plannedFixChecks;
    const finalPlannedLogical = finalPlannedChargeable + reusedTaskIds.size + routingPlan.skipped.length;
    state.updateRunPlan(runId, {
      planned:
        finalPlannedLogical +
        optionalEquivalenceReservation(
          profile.verify,
          finalPlannedChargeable,
          opts.config.review.max_planned_runs,
        ),
      profile: profile.name,
      chunks: reviewPlan.chunks,
      samples: routingPlan.runnableRuns,
      models,
    });
    cacheAccounting = plannedCacheAccounting;
    const finalPaidReviewers = new Map<string, { reviewer: Reviewer; model: string; instances: number }>();
    for (const task of reusableTasks) {
      if (cachePlan.active && reusedTaskIds.has(task.task_index)) continue;
      const key = `${task.reviewer}\0${task.model}`;
      const paid = finalPaidReviewers.get(key);
      if (paid) paid.instances += 1;
      else finalPaidReviewers.set(key, { reviewer: task.reviewer, model: task.model, instances: 1 });
    }
    const finalReviewEstimate =
      maxCost === undefined
        ? null
        : finalPaidReviewers.size === 0
          ? 0
          : estimatedMeteredReviewCost(state, runner, {
              repo: repoKey,
              prices: opts.config.prices,
              reviewers: [...finalPaidReviewers.values()],
            });
    const finalVerifierEstimate =
      finalVerifierTasks === 0
        ? 0
        : (estimatedMeteredReviewCost(state, runner, {
            repo: repoKey,
            prices: opts.config.prices,
            reviewers: [
              { reviewer: "verifier", model: models.verifier as string, instances: finalVerifierTasks },
            ],
          }) ?? 0);
    // A continuation uses observed cumulative accounting, never history as evidence
    // of completeness. Only the established post-review missing-price path omits it.
    const refuseObservedCost = (
      accounting: ReturnType<typeof aggregateRunCosts>,
      checkpoint: NonNullable<Parameters<StateDb["finishRun"]>[1]>,
      chargeable: number,
      logical: number,
      attempts: number,
      steps: number,
      postReview = false,
    ): PrReviewResult | undefined => {
      throwIfAborted(activeSignal);
      const skipMissingPrice =
        postReview && accounting.unpriced_models.length > 0 && !accounting.cost_components?.subscription;
      const decision = selectCostGuard({
        force: opts.force ?? false,
        planned: 0, // Size admission remains with the existing full-plan guards.
        maxPlannedRuns: opts.config.review.max_planned_runs,
        measuredCost: skipMissingPrice ? 0 : realSpendCost(accounting).cost_usd,
        ...(skipMissingPrice ? {} : { measuredCostComplete: realSpendCost(accounting).cost_complete }),
        estimatedCost: null,
        ...(maxCost === undefined ? {} : { maxCost }),
      });
      if (!decision) return;
      const task_counts = {
        planned: logical,
        completed: checkpoint.completed ?? 0,
        successful: checkpoint.successful ?? 0,
        failed: checkpoint.failed ?? 0,
      };
      const stats = {
        ...checkpoint,
        ...accounting,
        ...(accounting.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: accounting.tokens_cache_read }),
        ...cacheAccounting,
        ...task_counts,
        task_counts,
        cost_usd: accounting.unpriced_models.length ? null : accounting.cost_usd,
        findings_n: 0,
        attempts,
        steps,
        refusal: { planned: chargeable, max: opts.config.review.max_planned_runs, reason: decision.reason },
        models,
        static_checks: staticChecks,
      };
      // biome-ignore lint/performance/noDelete: unknown cache aliases must be absent, including inherited checkpoints.
      if (accounting.cache_detail_complete === false) delete stats.cached_input_tokens;
      human?.(decision.text);
      state.updateRunPlan(persistedRunId, {
        planned: logical,
        profile: profile.name,
        chunks,
        samples: cacheAccounting.tasks_total,
        models,
      });
      state.finishRun(persistedRunId, {
        ...stats,
        status: "refused",
        profile: profile.name,
        chunks,
        skipped: { ...checkpoint.skipped, refusal: { reason: decision.reason } } as ReviewerSkippedStats,
      });
      const approval = decideApproval({ mode: opts.config.github.approve, status: "refused", findings: [] });
      const outputStats = toOutputStats({ ...stats, ...(approval ? { approval } : {}) });
      emitStarted?.();
      if (outputFormat === "json")
        out?.(
          serializeFinalJson(
            finalOutput(
              persistedRunId,
              "pr",
              repoKey,
              opts.number,
              input,
              profile,
              reviewPlan,
              [],
              {},
              outputStats,
              2,
              initialDocumentation,
            ),
          ),
        );
      terminalEmitted = true;
      sink.emit({ type: "run.completed", stats: outputStats, exit_code: 2 });
      return {
        exitCode: 2,
        posted: false,
        findings: 0,
        inline: 0,
        overflow: 0,
        plannedRuns: chargeable,
        maxPlannedRuns: opts.config.review.max_planned_runs,
        refusalReason: decision.reason,
        text: decision.text,
        runId: persistedRunId,
      };
    };
    const gateRefusal = refuseObservedCost(
      gateAccounting,
      {
        ...gate.task_counts,
        tokens_est: gate.tokens_est,
        ...(gateAccounting.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: gateAccounting.tokens_cache_read }),
      },
      finalPlannedChargeable,
      finalPlannedLogical,
      gate.task_counts.completed,
      gateSteps(),
    );
    if (gateRefusal) return gateRefusal;
    const finalGuard = selectCostGuard({
      force: opts.force ?? false,
      planned: finalPlannedChargeable,
      maxPlannedRuns: opts.config.review.max_planned_runs,
      estimatedCost:
        finalReviewEstimate === null
          ? null
          : finalReviewEstimate + finalVerifierEstimate + realSpendCost(gateAccounting).cost_usd,
      measuredCost: realSpendCost(gateAccounting).cost_usd,
      measuredCostComplete: realSpendCost(gateAccounting).cost_complete,
      ...(maxCost === undefined ? {} : { maxCost }),
    });
    if (finalGuard) {
      const stats = {
        ...gateAccounting,
        ...gate.task_counts,
        planned: finalPlannedLogical,
        task_counts: { ...gate.task_counts, planned: finalPlannedLogical },
        tokens_est: gate.tokens_est,
        ...(gateAccounting.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: gateAccounting.tokens_cache_read }),
        chunks_reused: cacheAccounting.cache.reused,
        ...cacheAccounting,
        findings_n: 0,
        attempts: gate.task_counts.completed,
        steps: gateSteps(),
        refusal: {
          planned: finalPlannedChargeable,
          max: opts.config.review.max_planned_runs,
          reason: finalGuard.reason,
        },
        models,
        static_checks: staticChecks,
      };
      const approval = decideApproval({ mode: opts.config.github.approve, status: "refused", findings: [] });
      const outputStats = { ...stats, ...(approval ? { approval } : {}) };
      state.finishRun(runId, {
        ...stats,
        tokens_est: gate.tokens_est,
        ...(gateAccounting.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: gateAccounting.tokens_cache_read }),
        ...cacheAccounting,
        chunks_reused: cacheAccounting.cache.reused,
        findings_n: 0,
        profile: profile.name,
        models,
        fix_checks: 0,
        skipped: { refusal: { reason: finalGuard.reason } } as ReviewerSkippedStats,
        status: "refused",
      });
      const final = finalOutput(
        runId ?? sinkOptions.runId,
        "pr",
        repoKey,
        opts.number,
        input,
        profile,
        reviewPlan,
        [],
        {},
        outputStats,
        2,
        initialDocumentation,
      );
      if (outputFormat === "json") out?.(serializeFinalJson(final));
      emitStarted();
      terminalEmitted = true;
      sink?.emit({ type: "run.completed", stats: toOutputStats(outputStats), exit_code: 2 });
      return {
        exitCode: 2,
        posted: false,
        findings: 0,
        inline: 0,
        overflow: 0,
        plannedRuns: finalPlannedChargeable,
        maxPlannedRuns: opts.config.review.max_planned_runs,
        refusalReason: finalGuard.reason,
        text: finalGuard.text,
        runId,
      };
    }
    emitStarted();
    const gateStages = () =>
      gate.planned
        ? [
            {
              name: "gate",
              model: (models.gate ?? models.classifier) as string,
              usage: gate.usage,
              attempts: gate.task_counts.completed,
              usageComplete: gate.usageComplete,
              attempt_costs: gate.attempt_costs,
              ...(gate.cost_reported === undefined ? {} : { costReported: gate.cost_reported }),
            },
          ]
        : [];
    const gateTaskCounts = () => gate.task_counts;
    failureStats = {
      ...gateTaskCounts(),
      ...aggregateRunCosts([], models, opts.config.prices, gateStages()),
      tokens_est: gate.tokens_est,
      ...(gateAccounting.cache_detail_complete === false
        ? {}
        : { cached_input_tokens: gateAccounting.tokens_cache_read }),
      models,
    };
    failureAttempts = gateAttempts();
    failureSteps = gateSteps();
    let fixCheckFailed = false;
    let fixDocumentation: Awaited<ReturnType<typeof runDocumentationInventory>> | undefined;
    let finalFixDocumentation: Awaited<ReturnType<typeof runDocumentationInventory>> | undefined;
    let fixCheck: Awaited<ReturnType<typeof executePreparedFixCheck>> | undefined;
    let fixInventoryCheckpoint = {
      usage: { ...zeroUsage },
      tokens_est: 0,
      usageComplete: true,
      task_counts: { planned: fixInventoryRuns, completed: 0, successful: 0, failed: 0 },
      attempt_costs: [] as StageAttemptCost[],
    };
    let fixInventoryEventError: unknown;
    const currentFixCheckStages = () => {
      const inventory = fixDocumentation ?? fixInventoryCheckpoint;
      return [
        {
          name: "fix-documentation",
          model: models.verifier as string,
          usage: inventory.usage,
          attempts: inventory.attempt_costs?.length ?? inventory.task_counts.completed,
          usageComplete: inventory.usageComplete,
          attempt_costs: "attempt_costs" in inventory ? inventory.attempt_costs : undefined,
          ...("cost_reported" in inventory && typeof inventory.cost_reported === "number"
            ? { costReported: inventory.cost_reported }
            : {}),
        },
        ...(fixCheck
          ? [
              {
                name: "fix-check",
                model: models.verifier as string,
                usage: fixCheck.usage,
                attempts: fixCheck.attempts,
                usageComplete: fixCheck.usageComplete,
                attempt_costs: fixCheck.attempt_costs,
                ...(fixCheck.cost_reported === undefined ? {} : { costReported: fixCheck.cost_reported }),
              },
            ]
          : []),
      ];
    };
    const currentFixTaskCounts = () => {
      const taskCounts = (fixDocumentation ?? fixInventoryCheckpoint).task_counts;
      return {
        planned: fixInventoryRuns + plannedFixChecks,
        completed: taskCounts.completed + (fixCheck?.task_counts.completed ?? 0),
        successful: taskCounts.successful + (fixCheck?.task_counts.successful ?? 0),
        failed: taskCounts.failed + (fixCheck?.task_counts.failed ?? 0),
      };
    };
    const checkpointFixCheckFailure = () => {
      const inventory = fixDocumentation ?? fixInventoryCheckpoint;
      const taskCounts = currentFixTaskCounts();
      const accounting = aggregateRunCosts([], models, opts.config.prices, [
        ...gateStages(),
        ...currentFixCheckStages(),
      ]);
      failureStats = {
        ...mergeGateTaskCounts(taskCounts, gate),
        tokens_est: inventory.tokens_est + (fixCheck?.tokens_est ?? 0) + gate.tokens_est,
        ...(accounting.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: accounting.tokens_cache_read }),
        ...accounting,
        cost_usd: accounting.unpriced_models.length ? null : accounting.cost_usd,
        fix_checks: fixCheck?.fix_checks ?? plannedFixChecks,
        models,
      };
      failureAttempts =
        (inventory.attempt_costs?.length ?? inventory.task_counts.completed) +
        (fixCheck?.attempts ?? 0) +
        gateAttempts();
      failureSteps = (fixCheck?.steps ?? 0) + gateSteps();
    };
    if (fixInventoryRuns > 0) {
      try {
        fixDocumentation = await runDocumentationInventory({
          contributors: fixDocumentationContributors,
          cwd: input.cwd,
          approvedPackages: new Set(opts.config.documentation.packages),
          ...(documentationProvider ? { provider: documentationProvider } : {}),
          runner,
          model: models.verifier as string,
          candidatePrefix: "fix-documentation",
          ...(activeSignal ? { signal: activeSignal } : {}),
          onProgress: (event) => {
            if (!opts.quiet) progress?.(`fix documentation ${event.index}/${event.total} ${event.event}`);
            if (event.event === "completed") {
              if (fixInventoryEventError) throw fixInventoryEventError;
              const usage = event.result?.usage ?? zeroUsage;
              for (const key of Object.keys(fixInventoryCheckpoint.usage) as (keyof typeof zeroUsage)[])
                fixInventoryCheckpoint.usage[key] += usage[key];
              fixInventoryCheckpoint.attempt_costs.push(...(event.result?.attempt_costs ?? []));
              fixInventoryCheckpoint.tokens_est += event.result?.tokens_est ?? 0;
              fixInventoryCheckpoint.usageComplete &&= event.result?.usageComplete ?? false;
              fixInventoryCheckpoint.task_counts.completed++;
              if (event.failed) fixInventoryCheckpoint.task_counts.failed++;
              else fixInventoryCheckpoint.task_counts.successful++;
              checkpointFixCheckFailure();
              try {
                emit({
                  type: "task.completed",
                  reviewer: "verifier",
                  chunk: event.index,
                  sample: 1,
                  duration_ms: 0,
                  findings_n: 0,
                  completed: event.index,
                  total: event.total,
                  usage,
                  classification: "documentation",
                  ...(event.task_id ? { task_id: event.task_id } : {}),
                  model: models.verifier as string,
                  ...(event.failed ? { failed: true } : {}),
                  ...(event.failure ? { failure: event.failure } : {}),
                  ...toOutputStageCost(
                    {
                      name: "fix-documentation",
                      model: models.verifier as string,
                      usage,
                      attempts: event.result?.attempt_costs.length ?? 0,
                      usageComplete: (event.result?.usageComplete ?? false) && !event.failed,
                      attempt_costs: event.result?.attempt_costs ?? [],
                    },
                    opts.config.prices,
                  ),
                  tokens_est: event.result?.tokens_est ?? 0,
                  remaining_est_ms: 0,
                });
              } catch (error) {
                fixInventoryEventError = error;
                throw error;
              }
            }
          },
        });
      } catch (error) {
        const partial = partialDocumentationInventory(error);
        if (partial) {
          fixDocumentation = partial;
          checkpointFixCheckFailure();
        }
        throw error;
      }
      fixInventoryCheckpoint = { ...fixDocumentation, attempt_costs: fixDocumentation.attempt_costs ?? [] };
      checkpointFixCheckFailure();
    }
    const fixInventoryRefusal = refuseObservedCost(
      aggregateRunCosts([], models, opts.config.prices, [...gateStages(), ...currentFixCheckStages()]),
      failureStats ?? {},
      finalPlannedChargeable,
      finalPlannedLogical,
      gate.task_counts.completed + fixInventoryCheckpoint.attempt_costs.length,
      gateSteps(),
    );
    if (fixInventoryRefusal) return fixInventoryRefusal;
    let fixCheckDispatchRejected = false;
    if (preparedFixCheck && fixCheckOptions)
      try {
        fixCheck = await executePreparedFixCheck(
          {
            ...fixCheckOptions,
            shouldApplyEffects: shouldPost,
            onBeforePost: () => {
              try {
                opts.onBeforeReviewPost?.(input.head_sha);
              } catch (error) {
                fixCheckDispatchRejected = true;
                throw error;
              }
            },
            ...(fixDocumentation ? { documentation: fixDocumentation } : {}),
          },
          preparedFixCheck,
        );
        finalFixDocumentation = fixCheck.documentation;
        const incompleteThreadListing = openFindings.length > 0 && !preparedFixCheck.threads_available;
        fixCheckFailed = Boolean(preparedFixCheck.preparation_failure || incompleteThreadListing);
        checkpointFixCheckFailure();
        if (fixCheckFailed) human?.(`Fix-check failed: ${fixCheck.diagnostics.join("; ")}`);
      } catch (error) {
        fixCheck = partialFixCheck(error);
        finalFixDocumentation = fixCheck?.documentation;
        fixCheckFailed = true;
        checkpointFixCheckFailure();
        if (fixCheckDispatchRejected || activeSignal?.aborted || isAbort(error) || fatalRunCode(error))
          throw error;
        human?.(`Fix-check failed: ${message(error)}`);
      }
    const fixCheckStages = currentFixCheckStages();
    const fixCheckAccounting = aggregateRunCosts([], models, opts.config.prices, [
      ...gateStages(),
      ...fixCheckStages,
    ]);
    const fixCheckRefusal = refuseObservedCost(
      fixCheckAccounting,
      failureStats ?? {},
      finalPlannedChargeable,
      finalPlannedLogical,
      gate.task_counts.completed + fixInventoryCheckpoint.attempt_costs.length + (fixCheck?.attempts ?? 0),
      (fixCheck?.steps ?? 0) + gateSteps(),
    );
    if (fixCheckRefusal) return fixCheckRefusal;
    const fixDocumentationTasks = fixDocumentation?.task_counts ?? {
      planned: 0,
      completed: 0,
      successful: 0,
      failed: 0,
    };
    const fixTaskCounts = currentFixTaskCounts();
    const needsALook = fixCheck
      ? fixCheck.outcomes
          .filter((outcome) => outcome.status === "unsure")
          .map((outcome) => {
            const finding = state.lookupFeedbackState({
              repo: repoKey,
              pr: opts.number,
              fingerprint: outcome.fingerprint,
            });
            return {
              file: finding?.current_path ?? finding?.file ?? "unknown",
              fingerprint: outcome.fingerprint,
            };
          })
      : [];
    const openByLocation = fixCheck
      ? new Map(
          fixCheck.outcomes.flatMap((outcome) => {
            if (!outcome.file || outcome.line === undefined || outcome.status === "fixed") return [];
            const ruleId = ruleByFingerprint.get(outcome.fingerprint);
            return [
              [
                `${outcome.file}\0${outcome.line}${ruleId ? `\0${ruleId}` : ""}`,
                outcome.fingerprint,
              ] as const,
            ];
          }),
        )
      : undefined;
    const staticFailed = hasFailedBuiltin(staticResults);
    const fixOnlyStatus =
      fixCheckFailed || fixTaskCounts.failed > 0 || staticFailed ? "partial" : "completed";
    const fixOnlyExitCode = fixOnlyStatus === "partial" ? 2 : 0;
    if (!opts.force && trivial.reason) {
      runId = runId ?? randomUUID();
      reviewPlan = { ...reviewPlan, reviewRuns: 0 };
      const added = new Map(
        [...input.full_added_lines.entries()].map(([file, lines]) => [file, new Set(lines)]),
      );
      const filtered = await filterFindings({
        repoKey,
        cwd: input.cwd,
        findings: staticFindings,
        posted: state.postedFingerprints(repoKey, opts.number),
        ...(openByLocation ? { openByLocation } : {}),
        rejected: state.rejectedFingerprints(repoKey),
        maxInline: opts.config.review.max_inline,
        inlineMinSeverity: opts.config.review.inline_min_severity,
        nitpicks,
        riskReport: risk.report,
        inDiff: (finding) => added.get(finding.file)?.has(finding.line) ?? false,
        learnings,
      });
      const plan = buildGithubReviewPlan({
        findings: filtered.findings,
        inline: filtered.inline,
        overflow: filtered.inlineOverflow,
      });
      const stats = {
        ...fixTaskCounts,
        tokens_est: (fixDocumentation?.tokens_est ?? 0) + (fixCheck?.tokens_est ?? 0),
        chunks_reused: 0,
        ...(fixCheckAccounting.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: fixCheckAccounting.tokens_cache_read }),
        findings_n: filtered.findings.length,
        attempts: (fixDocumentation?.attempt_costs?.length ?? 0) + (fixCheck?.attempts ?? 0),
        steps: fixCheck?.steps ?? 0,
        ...fixCheckAccounting,
        models,
        static_checks: staticChecks,
        skipped_reason: trivial.reason,
        excluded: selection.excluded,
        selection_diagnostics: diagnostics,
        fix_checks: fixCheck?.fix_checks ?? 0,
        dropped_low: filtered.droppedLow,
        inline_overflow: filtered.inlineOverflow.length,
      };
      const approval = decideApproval({
        mode: opts.config.github.approve,
        status: fixOnlyStatus,
        findings: staticFindings,
      });
      const outputStats = { ...stats, ...(approval ? { approval } : {}) };
      const finalFixQualification = finalFixDocumentation
        ? qualifyDocumentation(finalFixDocumentation)
        : undefined;
      const finalDocumentation = documentationOutput({
        enabled: opts.config.documentation.enabled,
        findings: filtered.findings,
        scopes:
          finalFixDocumentation && finalFixQualification
            ? [
                {
                  inventory: finalFixDocumentation,
                  qualification: finalFixQualification,
                  findings: finalFixQualification.findings,
                },
              ]
            : [],
      });
      const text = [
        `Skipped review: ${trivial.reason}`,
        selectionText(selection.excluded, diagnostics),
        renderPrSummary({
          findings: filtered.findings,
          inline: filtered.inline,
          nitpicks: filtered.nitpicks,
          outsideDiff: filtered.outsideDiff,
          inlineOverflow: filtered.inlineOverflow,
          static: staticResults,
          static_checks: staticChecks,
          diagnostics,
          documentation: finalDocumentation,
          ...(approval ? { approval } : {}),
          footer: {
            enabled: opts.config.output.footer,
            url: opts.config.output.footer_url,
            label: opts.config.output.footer_label,
            runId: runId ?? sinkOptions.runId,
            ...(footerApp ? { app: footerApp } : {}),
          },
          ...(fixCheck
            ? {
                sinceLastReview: {
                  fixed: fixCheck.fixed,
                  still_open: fixCheck.still_open,
                  unsure: fixCheck.unsure,
                  new: filtered.findings.length,
                  needsALook,
                },
              }
            : {}),
        }),
      ]
        .filter(Boolean)
        .join("\n\n");
      const final = finalOutput(
        runId ?? sinkOptions.runId,
        "pr",
        repoKey,
        opts.number,
        input,
        emptyProfile,
        reviewPlan,
        filtered.findings,
        {},
        outputStats,
        fixOnlyExitCode,
        finalDocumentation,
        fixOnlyStatus,
      );
      emitStarted();
      sink.emit({ type: "documentation.updated", documentation: finalDocumentation });
      if (shouldPost) {
        // X dispatch belongs to beforeWrite, after read-only posting preparation.
        const result = await provider.postReview(ref, {
          ...(opts.onBeforeReviewPost
            ? { beforeWrite: () => opts.onBeforeReviewPost?.(input.head_sha) }
            : {}),
          commitId: input.head_sha,
          event: "COMMENT",
          comments: plan.comments,
          summaryMarkdown: text,
          reviewBody: {
            context: {
              baseSha: input.base_sha,
              headSha: input.head_sha,
              profile: emptyProfile.name,
              scope: input.scope ?? "full",
              ...(input.scope_reason !== undefined ? { scopeReason: input.scope_reason } : {}),
              runId: runId ?? sinkOptions.runId,
              status: fixOnlyStatus,
              skippedReason: trivial.reason,
            },
            findings: plan.inline,
          },
          ...(current?.summary_comment_id ? { existingSummaryId: current.summary_comment_id } : {}),
        });
        const postedFindings: PostedFinding[] = [];
        for (const finding of plan.inline) {
          const comment_id = result.commentIds[finding.fingerprint];
          const blob = input.head_blobs?.get(finding.file);
          const current_blob = blob && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(blob) ? blob : undefined;
          if (comment_id)
            postedFindings.push({
              finding,
              comment_id,
              current_sha: input.head_sha,
              ...(current_blob ? { current_blob } : {}),
            });
          else human?.(`Warning: missing posted comment id: ${finding.fingerprint}`);
        }
        state.recordSuccessfulPost({
          repo: repoKey,
          pr: opts.number,
          head_sha: input.head_sha,
          summary_comment_id: result.summaryId,
          run_id: runId,
          ...fixTaskCounts,
          findings: postedFindings,
          findings_n: filtered.findings.length,
          tokens_est: (fixDocumentation?.tokens_est ?? 0) + (fixCheck?.tokens_est ?? 0),
          ...(fixCheckAccounting.cache_detail_complete === false
            ? {}
            : { cached_input_tokens: fixCheckAccounting.tokens_cache_read }),
          ...fixCheckAccounting,
          status: fixOnlyStatus,
          profile: emptyProfile.name,
          chunks: 0,
          samples: 0,
          summary_markdown: text,
          static_pending: staticPending,
          fix_checks: fixCheck?.fix_checks ?? 0,
          continuity: preparedContinuity(input),
        });
      } else {
        state.finishRun(runId, {
          ...fixTaskCounts,
          tokens_est: (fixDocumentation?.tokens_est ?? 0) + (fixCheck?.tokens_est ?? 0),
          ...(fixCheckAccounting.cache_detail_complete === false
            ? {}
            : { cached_input_tokens: fixCheckAccounting.tokens_cache_read }),
          ...fixCheckAccounting,
          status: fixOnlyStatus,
          findings_n: filtered.findings.length,
          models,
          fix_checks: fixCheck?.fix_checks ?? 0,
        });
      }
      if (outputFormat === "text") out?.(text);
      if (outputFormat === "json") out?.(serializeFinalJson(final));
      for (const finding of filtered.findings) {
        const ruleText = ruleTextFor(finding);
        sink?.emit({
          type: "finding.added",
          finding,
          ...(ruleText ? { rule_text: ruleText } : {}),
        });
      }
      sink?.emit({ type: "run.skipped", reason: trivial.reason });
      terminalEmitted = true;
      sink?.emit({
        type: "run.completed",
        stats: toOutputStats(outputStats),
        exit_code: fixOnlyExitCode,
        ...(fixOnlyStatus === "partial" ? { status: fixOnlyStatus } : {}),
      });
      return {
        exitCode: fixOnlyExitCode,
        posted: shouldPost,
        findings: filtered.findings.length,
        inline: filtered.inline.length,
        overflow: filtered.inlineOverflow.length,
        text,
        runId,
        ...(fixOnlyStatus === "partial" ? { runStatus: fixOnlyStatus } : {}),
      };
    }
    const activeRunId = runId;
    const signal = activeSignal;
    throwIfAborted(signal);
    const logicalTasks = reusableTasks.length;
    const reusedCount = cachePlan.reusedTasks.length;
    state.updateRunPlan(activeRunId, {
      planned: logicalTasks,
      profile: profile.name,
      chunks,
      samples: cacheAccounting.tasks_total,
      models,
    });
    emitStarted();
    stage(progress, opts, "review", "start");
    sink?.emit({ type: "stage.started", stage: "review" });
    for (const [index, task] of cachePlan.reusedTasks.entries()) {
      const findings_n = cachePlan.hits
        .filter((hit) => hit.tasks.some((item) => item.task_index === task.task_index))
        .flatMap((hit) => hit.group.candidates)
        .filter((candidate) => candidate.samples.includes(task.sample_index)).length;
      const event = {
        stage: "review",
        reviewer: task.reviewer,
        chunk: task.chunk_index + 1,
        sample: task.sample_index + 1,
        kind: task.kind,
        chunk_id: task.chunk_id,
        task_id: task.task_id,
        variant: task.variant,
        duration_ms: 0,
        findings_n,
        tokens_est: 0,
        remaining_est_ms: 0,
        completed: index + 1,
        total: logicalTasks,
      };
      if (!opts.quiet) progress?.(formatProgress(event));
      sink?.emit({
        ...event,
        type: "task.completed",
        usage: zeroUsage,
        cost_usd: 0,
        cached_input_tokens: 0,
        reused: true,
      });
    }
    let review: Awaited<ReturnType<typeof runConfiguredReviews>>;
    const recordReviewFailureStats = (
      partial: Awaited<ReturnType<typeof runConfiguredReviews>>,
      inventory:
        | (Pick<
            Awaited<ReturnType<typeof runDocumentationInventory>>,
            "usage" | "tokens_est" | "usageComplete" | "attempt_costs"
          > & { cost_reported?: number })
        | undefined = documentation,
    ) => {
      const instances = partial.instances ?? [];
      const capCounts = {
        timed_out: instances.filter((instance) => instance.timed_out === true).length,
        finalized_after_cap: instances.filter((instance) => instance.finalized_after_cap === true).length,
      };
      const prefix = prefixCacheMeasurement(instances);
      prefixCache = prefix;
      const accounting = aggregateRunCosts(instances, models, opts.config.prices, [
        ...gateStages(),
        ...fixCheckStages,
        ...(inventory
          ? [
              {
                name: "documentation",
                model: models.verifier as string,
                usage: inventory.usage,
                attempts: inventory.attempt_costs?.length ?? 0,
                usageComplete: inventory.usageComplete,
                attempt_costs: "attempt_costs" in inventory ? inventory.attempt_costs : undefined,
                ...(inventory.cost_reported === undefined ? {} : { costReported: inventory.cost_reported }),
              },
            ]
          : []),
      ]);
      failureStats = {
        tokens_est:
          partial.tokens_est +
          (inventory?.tokens_est ?? 0) +
          (fixDocumentation?.tokens_est ?? 0) +
          (fixCheck?.tokens_est ?? 0) +
          gate.tokens_est,
        ...(accounting.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: accounting.tokens_cache_read }),
        ...mergeGateTaskCounts(
          {
            planned: (partial.task_counts?.planned ?? 0) + documentationTasks.planned + fixTaskCounts.planned,
            completed:
              (partial.task_counts?.completed ?? 0) + documentationTasks.completed + fixTaskCounts.completed,
            successful:
              (partial.task_counts?.successful ?? 0) +
              documentationTasks.successful +
              fixTaskCounts.successful,
            failed: (partial.task_counts?.failed ?? 0) + documentationTasks.failed + fixTaskCounts.failed,
          },
          gate,
        ),
        ...capCounts,
        ...accounting,
        cost_usd: accounting.unpriced_models.length ? null : accounting.cost_usd,
        cost_complete: accounting.cost_complete,
        findings_n: partial.findings.length,
        fix_checks: fixCheck?.fix_checks ?? plannedFixChecks,
        profile: profile.name,
        chunks,
        chunks_reused: cacheAccounting.cache.reused,
        ...cacheAccounting,
        samples: cacheAccounting.tasks_total,
        instances,
        ...(prefix.measured
          ? { prefix_cache_hits: prefix.hits, prefix_cache_measured: prefix.measured }
          : {}),
        ...(partial.skipped ? { skipped: partial.skipped } : {}),
        models,
      };
      failureAttempts =
        partial.attempts +
        (inventory?.attempt_costs?.length ?? 0) +
        (fixDocumentation?.attempt_costs?.length ?? 0) +
        (fixCheck?.attempts ?? 0) +
        gateAttempts();
      failureSteps = partial.steps + (fixCheck?.steps ?? 0) + gateSteps();
      return prefix;
    };
    try {
      const debugArtifacts = opts.debugArtifacts
        ? createDebugArtifactSink({
            statePath: defaultStatePath(),
            runId: activeRunId,
            reviewRoot: input.cwd,
            warn: cleanupWarning,
          })
        : undefined;
      if (debugArtifacts)
        cleanupWarning(
          `Private debug artifacts (sensitive; capture may be unavailable): ${debugArtifacts.path}`,
        );
      review = await runConfiguredReviews(input, rules, runner, activeReviewers, packContext, {
        profile,
        documentationByChunk,
        repoKey,
        runId: activeRunId,
        signal,
        captureAttribution: cachePlan.active || profile.verify,
        selectTask: (task) => (reusedTaskIds.has(task.task_index) ? "reuse" : "run"),
        onInitialTurnProgress: (event) =>
          sink?.emit({
            type: "heartbeat",
            stage: "review",
            reviewer: event.reviewer,
            turns: event.current_turns,
            max_turns: event.max_turns,
            task_id: event.task_id,
          }),
        onReviewerOutput: (output) => state.putReviewerOutput(activeRunId, output.task_id, output),
        ...(debugArtifacts
          ? {
              onApplicationPrompt: debugArtifacts.capture,
              onApplicationPromptWarning: () => cleanupWarning(DEBUG_ARTIFACT_WARNING),
            }
          : {}),
        onReviewerOutputWarning: () =>
          (opts.stderr ?? human ?? console.error)("Warning: reviewer output diagnostics not stored."),
        onProgress: (event) => {
          const current = { ...event, completed: reusedCount + event.completed, total: logicalTasks };
          state.updateRunProgress(activeRunId, { completed: current.completed });
          if (!opts.quiet) progress?.(formatProgress(current));
          sink?.emit({
            type: "task.completed",
            reviewer: event.reviewer,
            chunk: event.chunk,
            sample: event.sample,
            kind: event.kind,
            chunk_id: event.chunk_id,
            task_id: event.task_id,
            duration_ms: event.duration_ms,
            findings_n: event.findings_n,
            completed: current.completed,
            total: current.total,
            usage: event.usage,
            ...(event.usage_detail_complete === undefined
              ? {}
              : { usage_detail_complete: event.usage_detail_complete }),
            model: event.model,
            variant: event.variant,
            ...(event.effective_effort ? { effective_effort: event.effective_effort } : {}),
            ...(event.variant_ignored ? { variant_ignored: true } : {}),
            ...(event.variant_downgraded ? { variant_downgraded: true } : {}),
            ...(event.classification ? { classification: event.classification } : {}),
            ...(event.provenance ? { provenance: event.provenance } : {}),
            ...(event.failure ? { failed: true, failure: event.failure } : {}),
            cost_usd: (() => {
              const cost = calculateCost(event.model, event.usage, opts.config.prices);
              return cost.priced ? cost.cost_usd : null;
            })(),
            tokens_est: event.tokens_est,
            ...(event.cached_input_tokens === undefined
              ? {}
              : { cached_input_tokens: event.cached_input_tokens }),
            remaining_est_ms: event.remaining_est_ms,
            reused: false,
            ...(event.timed_out ? { timed_out: true } : {}),
            ...(event.finalized_after_cap ? { finalized_after_cap: true } : {}),
          });
        },
        telemetry: telemetry(sink),
        exactChunks: scheduledChunks,
        routingPlan,
        ...(customAgents ? { customAgents } : {}),
      });
    } catch (error) {
      const partial = partialReview(error);
      if (!partial) throw error;
      recordReviewFailureStats(partial);
      for (const error of partial.infrastructureErrors ?? [])
        opts.stderr?.(`Review infrastructure failed (${error.task_ids.join(", ")}): ${error.message}`);
      if (signal?.aborted || fatalRunCode(error)) throw error;
      review = partial;
    }
    prefixCache = recordReviewFailureStats(review);
    throwIfAborted(signal);
    stage(progress, opts, "review", "end");
    sink?.emit({
      type: "stage.completed",
      stage: "review",
      counts: { findings: review.findings.length },
    });
    for (const failure of review.failures ?? [])
      human?.(`Reviewer ${failure.source} failed: ${failure.message}`);
    logSkipped(review.skipped, human);
    const documentationContributorsForRun = documentationContributors(review);
    const inventoryRuns =
      profile.verify && freshReviewRuns > 0
        ? documentationInventoryTaskCount(documentationContributorsForRun)
        : 0;
    const postReviewRuns = postReviewRunCount({
      verify: profile.verify,
      freshReviewRuns,
      findings: review.findings.length,
      contributors: documentationContributorsForRun,
      walkthrough: opts.config.review.walkthrough,
    });
    const postReviewChargeable =
      gate.planned + freshReviewRuns + fixInventoryRuns + plannedFixChecks + postReviewRuns;
    // Review owns the complete logical roster, including skips and reused identities once each.
    const postReviewLogical =
      gate.planned +
      (review.task_counts?.planned ?? routingPlan.logicalRuns) +
      fixInventoryRuns +
      plannedFixChecks +
      postReviewRuns;
    const cumulativeReviewAccounting = (verification?: Awaited<ReturnType<typeof runVerifyStage>>) =>
      aggregateRunCosts(review.instances ?? [], models, opts.config.prices, [
        ...gateStages(),
        ...fixCheckStages,
        ...(documentation
          ? [
              {
                name: "documentation",
                model: models.verifier as string,
                usage: documentation.usage,
                attempts: documentation.attempt_costs?.length ?? documentation.task_counts.completed,
                usageComplete: documentation.usageComplete,
                attempt_costs: documentation.attempt_costs,
                ...(documentation.cost_reported === undefined
                  ? {}
                  : { costReported: documentation.cost_reported }),
              },
            ]
          : []),
        ...(verification && profile.verify
          ? [
              {
                name: "verifier",
                model: models.verifier as string,
                usage: verification.usage,
                attempts: verification.attempts,
                usageComplete: verification.usageComplete,
                attempt_costs: verification.attempt_costs,
                ...(verification.cost_reported === undefined
                  ? {}
                  : { costReported: verification.cost_reported }),
              },
            ]
          : []),
      ]);
    const reviewAccounting = cumulativeReviewAccounting();
    const reviewCostRefusal = refuseObservedCost(
      reviewAccounting,
      failureStats ?? {},
      postReviewChargeable,
      postReviewLogical,
      review.attempts +
        gate.task_counts.completed +
        (fixDocumentation?.attempt_costs?.length ?? 0) +
        (fixCheck?.attempts ?? 0),
      review.steps + (fixCheck?.steps ?? 0) + gateSteps(),
      true,
    );
    if (reviewCostRefusal) return reviewCostRefusal;
    const estimatedAdditional =
      opts.config.review.max_cost_usd === undefined
        ? null
        : postReviewRuns === 0
          ? 0
          : estimatedMeteredReviewCost(state, runner, {
              repo: repoKey,
              prices: opts.config.prices,
              reviewers: [
                {
                  reviewer: "verifier",
                  model: models.verifier as string,
                  instances: postReviewRuns,
                },
              ],
            });
    const legacySkip =
      reviewAccounting.unpriced_models.length > 0 && !reviewAccounting.cost_components?.subscription;
    const postReviewGuard = selectCostGuard({
      force: opts.force ?? false,
      planned: postReviewChargeable,
      maxPlannedRuns: opts.config.review.max_planned_runs,
      measuredCost: legacySkip ? 0 : realSpendCost(reviewAccounting).cost_usd,
      ...(legacySkip ? {} : { measuredCostComplete: realSpendCost(reviewAccounting).cost_complete }),
      estimatedCost:
        estimatedAdditional === null || legacySkip
          ? null
          : realSpendCost(reviewAccounting).cost_usd + estimatedAdditional,
      ...(opts.config.review.max_cost_usd === undefined ? {} : { maxCost: opts.config.review.max_cost_usd }),
    });
    state.updateRunPlan(activeRunId, {
      planned:
        postReviewLogical +
        optionalEquivalenceReservation(
          profile.verify,
          postReviewChargeable,
          opts.config.review.max_planned_runs,
        ),
      profile: profile.name,
      chunks,
      samples: cacheAccounting.tasks_total,
      models,
    });
    if (postReviewGuard) {
      human?.(postReviewGuard.text);
      const taskCounts = review.task_counts ?? {
        planned: freshReviewRuns,
        completed: freshReviewRuns,
        successful: freshReviewRuns - (review.failures?.length ?? 0),
        failed: review.failures?.length ?? 0,
      };
      const refusalTaskCounts = mergeGateTaskCounts(
        {
          planned: postReviewLogical - gate.task_counts.planned,
          completed: taskCounts.completed + fixTaskCounts.completed,
          successful: taskCounts.successful + fixTaskCounts.successful,
          failed: taskCounts.failed + fixTaskCounts.failed,
        },
        gate,
      );
      const refusalStats = {
        tokens_est:
          review.tokens_est +
          (fixDocumentation?.tokens_est ?? 0) +
          (fixCheck?.tokens_est ?? 0) +
          gate.tokens_est,
        ...reviewAccounting,
        ...(reviewAccounting.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: reviewAccounting.tokens_cache_read }),
        chunks_reused: cacheAccounting.cache.reused,
        ...cacheAccounting,
        usage: {
          input: reviewAccounting.tokens_input,
          cache_read: reviewAccounting.tokens_cache_read,
          cache_write: reviewAccounting.tokens_cache_write,
          output: reviewAccounting.tokens_output,
          reasoning: reviewAccounting.tokens_reasoning,
          turns:
            (review.instances ?? []).reduce((sum, instance) => sum + (instance.usage?.turns ?? 0), 0) +
            gate.usage.turns,
        },
        cost_complete: reviewAccounting.cost_complete,
        ...(reviewAccounting.cost_components ? { cost_components: reviewAccounting.cost_components } : {}),
        ...(reviewAccounting.stage_attempts ? { stage_attempts: reviewAccounting.stage_attempts } : {}),
        unpriced_models: reviewAccounting.unpriced_models,
        instances: review.instances ?? [],
        task_counts: refusalTaskCounts,
        attempts:
          review.attempts +
          gate.task_counts.completed +
          (fixDocumentation?.attempt_costs?.length ?? 0) +
          (fixCheck?.attempts ?? 0),
        steps: review.steps + (fixCheck?.steps ?? 0) + gateSteps(),
        cost_usd: reviewAccounting.unpriced_models.length ? null : reviewAccounting.cost_usd,
        fix_checks: fixCheck?.fix_checks ?? 0,
        findings_n: 0,
        planned: refusalTaskCounts.planned,
        completed: refusalTaskCounts.completed,
        successful: refusalTaskCounts.successful,
        failed: refusalTaskCounts.failed,
        refusal: {
          planned: postReviewChargeable,
          max: opts.config.review.max_planned_runs,
          reason: postReviewGuard.reason,
        },
        models,
        static_checks: staticChecks,
      };
      const approval = decideApproval({ mode: opts.config.github.approve, status: "refused", findings: [] });
      const outputStats = { ...refusalStats, ...(approval ? { approval } : {}) };
      state.finishRun(activeRunId, {
        status: "refused",
        ...refusalStats,
        tokens_input: reviewAccounting.tokens_input,
        tokens_cache_read: reviewAccounting.tokens_cache_read,
        tokens_cache_write: reviewAccounting.tokens_cache_write,
        tokens_output: reviewAccounting.tokens_output,
        tokens_reasoning: reviewAccounting.tokens_reasoning,
        profile: profile.name,
        chunks,
        skipped: { refusal: { reason: postReviewGuard.reason } } as ReviewerSkippedStats,
      });
      terminalEmitted = true;
      if (outputFormat === "json")
        out?.(
          serializeFinalJson(
            finalOutput(
              activeRunId,
              "pr",
              repoKey,
              opts.number,
              input,
              profile,
              reviewPlan,
              [],
              {},
              outputStats,
              2,
              initialDocumentation,
            ),
          ),
        );
      sink?.emit({ type: "run.completed", stats: toOutputStats(outputStats), exit_code: 2 });
      return {
        exitCode: 2,
        posted: false,
        findings: 0,
        inline: 0,
        overflow: 0,
        plannedRuns: postReviewChargeable,
        maxPlannedRuns: opts.config.review.max_planned_runs,
        refusalReason: postReviewGuard.reason,
        text: postReviewGuard.text,
        runId,
      };
    }
    if (inventoryRuns > 0) {
      documentation = await runDocumentationInventory({
        contributors: documentationContributorsForRun,
        cwd: input.cwd,
        approvedPackages: new Set(opts.config.documentation.packages),
        ...(documentationProvider ? { provider: documentationProvider } : {}),
        runner,
        model: models.verifier as string,
        ...(signal ? { signal } : {}),
        onProgress: (event) => {
          const usage = event.result?.usage ?? zeroUsage;
          if (!opts.quiet) progress?.(`documentation ${event.index}/${event.total} ${event.event}`);
          if (event.event === "completed")
            sink?.emit({
              type: "task.completed",
              reviewer: "verifier",
              chunk: event.index,
              sample: 1,
              duration_ms: 0,
              findings_n: 0,
              completed: event.index,
              total: event.total,
              usage,
              classification: "documentation",
              ...(event.task_id ? { task_id: event.task_id } : {}),
              model: models.verifier as string,
              ...(event.failed ? { failed: true } : {}),
              ...(event.failure ? { failure: event.failure } : {}),
              ...toOutputStageCost(
                {
                  name: "documentation",
                  model: models.verifier as string,
                  usage,
                  attempts: event.result?.attempt_costs.length ?? 0,
                  usageComplete: event.result?.usageComplete ?? true,
                  attempt_costs: event.result?.attempt_costs ?? [],
                },
                opts.config.prices,
              ),
              tokens_est: event.result?.tokens_est ?? 0,
              remaining_est_ms: 0,
            });
        },
      }).catch((error: unknown) => {
        const partial = partialDocumentationInventory(error);
        if (partial) {
          documentation = partial;
          documentationTasks = partial.task_counts;
          recordReviewFailureStats(review);
        }
        throw error;
      });
    }
    documentationTasks = documentation?.task_counts ?? documentationTasks;
    recordReviewFailureStats(review);
    if (signal?.aborted) throwIfAborted(signal);
    const inventoryCostRefusal = refuseObservedCost(
      cumulativeReviewAccounting(),
      failureStats ?? {},
      postReviewChargeable,
      postReviewLogical,
      review.attempts +
        (documentation?.attempt_costs?.length ?? 0) +
        gate.task_counts.completed +
        (fixDocumentation?.attempt_costs?.length ?? 0) +
        (fixCheck?.attempts ?? 0),
      review.steps + (fixCheck?.steps ?? 0) + gateSteps(),
      true,
    );
    if (inventoryCostRefusal) return inventoryCostRefusal;
    let verified: Awaited<ReturnType<typeof runVerifyStage>>;
    if (profile.verify) {
      stage(progress, opts, "verify", "start");
      sink?.emit({ type: "stage.started", stage: "verify" });
      const memoModel = await verifierMemoModel(runner, models.verifier as string);
      try {
        verified = await runVerifyStage(
          input,
          review.findings,
          runner,
          models.verifier as string,
          {
            learnings: promptLearnings,
            toolHints: context.toolHints(),
          },
          {
            maxParallel: profile.max_parallel,
            signal,
            captureDispositions: true,
            ...(decision ? { decision } : {}),
            openPostedFingerprints: new Set(gateOpenFindings.map((finding) => finding.fingerprint)),
            ...(documentation ? { documentation } : {}),
            onProgress: (event) => {
              state.updateRunProgress(activeRunId, { completed: reviewPlan.reviewRuns });
              if (!opts.quiet) progress?.(formatProgress(event));
              sink?.emit({
                type: "task.completed",
                reviewer: event.reviewer,
                chunk: event.chunk,
                sample: event.sample,
                duration_ms: event.duration_ms,
                findings_n: event.findings_n,
                completed: event.completed,
                total: event.total,
                usage: event.usage,
                ...(event.failure
                  ? { task_id: event.task_id, model: event.model, failed: true, failure: event.failure }
                  : {}),
                ...toOutputStageCost(
                  {
                    name: "verifier",
                    model: models[event.reviewer] as string,
                    usage: event.usage,
                    attempts: event.attempts,
                    usageComplete: event.usageComplete,
                    ...(event.cost_reported === undefined ? {} : { costReported: event.cost_reported }),
                    ...(event.attempt_costs === undefined ? {} : { attempt_costs: event.attempt_costs }),
                  },
                  opts.config.prices,
                ),
                tokens_est: event.tokens_est,
                ...(event.cached_input_tokens === undefined
                  ? {}
                  : { cached_input_tokens: event.cached_input_tokens }),
                remaining_est_ms: event.remaining_est_ms,
              });
            },
            telemetry: telemetry(sink),
            ...(memoModel
              ? {
                  memo: {
                    repo: repoKey,
                    model: memoModel,
                    memo: {
                      lookup: (key) => state.lookupVerdict(key),
                      store: (entry) => state.upsertVerdict(entry),
                      warn: human,
                    },
                  },
                }
              : {}),
          },
        );
      } catch (error) {
        const partial = partialVerify(error);
        if (!partial) throw error;
        const completion = completeRun(review, partial);
        const accounting = aggregateRunCosts(review.instances ?? [], models, opts.config.prices, [
          {
            name: "verifier",
            model: models.verifier as string,
            usage: partial.usage,
            attempts: partial.attempts,
            usageComplete: partial.usageComplete,
            attempt_costs: partial.attempt_costs,
            ...(partial.cost_reported === undefined ? {} : { costReported: partial.cost_reported }),
          },
          ...fixCheckStages,
          ...gateStages(),
          ...(documentation
            ? [
                {
                  name: "documentation",
                  model: models.verifier as string,
                  usage: documentation.usage,
                  attempts: documentation.attempt_costs?.length ?? documentation.task_counts.completed,
                  usageComplete: documentation.usageComplete,
                  attempt_costs: documentation.attempt_costs,
                  ...(documentation.cost_reported === undefined
                    ? {}
                    : { costReported: documentation.cost_reported }),
                },
              ]
            : []),
        ]);
        failureStats = {
          ...failureStats,
          ...mergeGateTaskCounts(
            {
              planned: completion.task_counts.planned + documentationTasks.planned + fixTaskCounts.planned,
              completed:
                completion.task_counts.completed + documentationTasks.completed + fixTaskCounts.completed,
              successful:
                completion.task_counts.successful + documentationTasks.successful + fixTaskCounts.successful,
              failed: completion.task_counts.failed + documentationTasks.failed + fixTaskCounts.failed,
            },
            gate,
          ),
          tokens_est:
            review.tokens_est +
            partial.tokens_est +
            (documentation?.tokens_est ?? 0) +
            (fixDocumentation?.tokens_est ?? 0) +
            (fixCheck?.tokens_est ?? 0) +
            gate.tokens_est,
          ...(accounting.cache_detail_complete === false
            ? {}
            : { cached_input_tokens: accounting.tokens_cache_read }),
          ...accounting,
          cost_usd: accounting.unpriced_models.length ? null : accounting.cost_usd,
          cost_complete: accounting.cost_complete,
          fix_checks: fixCheck?.fix_checks ?? 0,
          instances: review.instances ?? [],
        };
        // biome-ignore lint/performance/noDelete: unknown cache aliases must be absent, including inherited checkpoints.
        if (accounting.cache_detail_complete === false) delete failureStats.cached_input_tokens;
        failureStats = {
          ...failureStats,
          chunks_reused: cacheAccounting.cache.reused,
          ...cacheAccounting,
          samples: cacheAccounting.tasks_total,
        };
        failureAttempts =
          review.attempts +
          partial.attempts +
          (documentation?.attempt_costs?.length ?? 0) +
          (fixDocumentation?.attempt_costs?.length ?? 0) +
          (fixCheck?.attempts ?? 0) +
          gateAttempts();
        failureSteps = review.steps + partial.steps + (fixCheck?.steps ?? 0) + gateSteps();
        throw error;
      }
    } else {
      verified = skipVerifyStage(review.findings);
    }
    throwIfAborted(signal);
    const runCompletion = completeRun(review, verified);
    const taskCounts = mergeGateTaskCounts(
      {
        planned: runCompletion.task_counts.planned + documentationTasks.planned + fixTaskCounts.planned,
        completed:
          runCompletion.task_counts.completed + documentationTasks.completed + fixTaskCounts.completed,
        successful:
          runCompletion.task_counts.successful + documentationTasks.successful + fixTaskCounts.successful,
        failed: runCompletion.task_counts.failed + documentationTasks.failed + fixTaskCounts.failed,
      },
      gate,
    );
    const verificationCostRefusal = refuseObservedCost(
      cumulativeReviewAccounting(verified),
      {
        ...failureStats,
        ...taskCounts,
        tokens_est: (failureStats?.tokens_est ?? 0) + verified.tokens_est,
        verifier_reused: verified.reused,
      },
      postReviewChargeable,
      postReviewLogical,
      review.attempts +
        verified.attempts +
        (documentation?.attempt_costs?.length ?? 0) +
        gate.task_counts.completed +
        (fixDocumentation?.attempt_costs?.length ?? 0) +
        (fixCheck?.attempts ?? 0),
      review.steps + verified.steps + (fixCheck?.steps ?? 0) + gateSteps(),
      true,
    );
    if (verificationCostRefusal) return verificationCostRefusal;
    let runStatus: "completed" | "partial" =
      runCompletion.status === "partial" ||
      !gate.usageComplete ||
      gate.task_counts.failed > 0 ||
      documentationTasks.failed > 0 ||
      fixCheckFailed ||
      fixTaskCounts.failed > 0 ||
      hasFailedBuiltin(staticResults)
        ? "partial"
        : "completed";
    const failedVerification = new Set(verified.failures.flatMap((failure) => failure.ids));
    const verifiedForOutput = {
      ...verified,
      findings: verified.findings.filter((finding) => !failedVerification.has(finding.id)),
    };
    for (const [key, secondSample] of secondSampleDecisions) {
      const chunk = scheduledChunks.find((candidate) => secondSampleDecisionKey(candidate) === key);
      const label = secondSampleTeacherLabel(
        review.attribution,
        review.findings,
        verified.dispositions,
        chunk?.chunk.id ?? "",
      );
      if (label) decision?.label(secondSample.rowId, label, "verified_samples");
    }
    if (profile.verify) {
      stage(progress, opts, "verify", "end");
      sink?.emit({
        type: "stage.completed",
        stage: "verify",
        counts: { findings: verifiedForOutput.findings.length },
      });
    }
    const cacheCreatedAt = opts.now?.() ?? new Date().toISOString();
    const verifiedDocumentation = documentation
      ? withVerifiedDocumentation(documentation, verifiedForOutput)
      : undefined;
    const cacheVerified = verifiedDocumentation
      ? { ...verifiedForOutput, documentation: verifiedDocumentation }
      : verifiedForOutput;
    const completion = cachePlan.active
      ? await completeLocalCache({
          plan: cachePlan,
          input,
          repoKey,
          runId,
          review,
          verify: cacheVerified,
          executionSignatureFor,
          profile,
          createdAt: cacheCreatedAt,
          documentationByChunk,
          ...(signal ? { signal } : {}),
        })
      : {
          findings: verifiedForOutput.findings,
          cacheRuns: new Map<string, string>(),
          attributions: new Map([...review.attributions].map(([id, value]) => [id, value.chunk_id])),
          proposals: [],
          documentation: undefined,
          equivalenceEligibility: freshEquivalenceEligibility(verifiedForOutput, review),
        };
    const documentationMerge = mergeDocumentation(verifiedDocumentation, completion.documentation);
    const documentationResult = documentationMerge.status === "valid" ? documentationMerge.value : undefined;
    const qualified = documentationResult ? qualifyDocumentation(documentationResult) : undefined;
    let qualifiedCompletion = completion;
    if (qualified) {
      if (qualified.suppressed.length) {
        const codes = [
          ...new Set(qualified.suppressed.map(({ reason }) => documentationSuppressionReasonCode(reason))),
        ].sort();
        human?.(
          `Documentation qualification suppressed ${qualified.suppressed.length} candidate finding(s): ${codes.join(", ")}.`,
        );
      }
      const qualifiedIds = new Set(qualified.findings.map((finding) => finding.id));
      qualifiedCompletion = {
        ...completion,
        findings: completion.findings.filter((finding) => qualifiedIds.has(finding.id)),
      };
    } else if (profile.verify && freshReviewRuns > 0 && documentationContributorsForRun.length > 0) {
      const withheld = completion.findings.length;
      qualifiedCompletion = { ...completion, findings: [] };
      if (withheld) human?.(`Documentation qualification suppressed ${withheld} finding(s): incomplete.`);
    }
    qualifiedCompletion = {
      ...qualifiedCompletion,
      findings: qualifiedCompletion.findings.flatMap((finding) => {
        const chunkId = qualifiedCompletion.attributions.get(finding.id);
        const documentation = chunkId ? documentationByChunk.get(chunkId) : undefined;
        const gated = documentation
          ? gateChunkDocumentationFinding(finding, documentation, "canonical")
          : finding.rule_id?.startsWith("docs:")
            ? undefined
            : finding;
        return gated ? [gated] : [];
      }),
    };
    if (
      cachePlan.active &&
      runStatus === "completed" &&
      (prSnapshot?.status !== "ready" || prSnapshot.binding.isUsable())
    )
      cacheAccounting = await persistLocalCache({
        plan: cachePlan,
        completion: qualifiedCompletion,
        executionSignatureFor,
        state,
        repoKey,
        runId,
        createdAt: cacheCreatedAt,
        ...(signal ? { signal } : {}),
        signatureFor,
      });
    const benchMetrics = {
      bench_recall: null,
      bench_precision: null,
      bench_coverage: null,
      bench_golden_digest: null,
      bench_status: null,
    };
    const benchmarkFindings = [
      ...staticResults.flatMap((result) => result.findings),
      ...risk.findings,
      ...(runStatus === "partial" ? review.findings : qualifiedCompletion.findings),
    ];
    if (runStatus === "completed" || benchmarkFindings.length > 0) {
      const benchmark = await captureBenchmarkSnapshot({
        runId,
        repo: repoKey,
        pr: opts.number,
        mode: "pr",
        scope: input.scope,
        headSha: input.head_sha,
        baseSha: input.base_sha,
        targetBaseSha: input.target_base_sha,
        sourceRoot: input.cwd,
        targetRoot: repo,
        findings: benchmarkFindings,
        ...(opts.now ? { capturedAt: opts.now() } : {}),
        complete: runStatus === "completed",
        ...(runStatus === "partial" ? { reasons: ["prediction snapshot incomplete"] } : {}),
      });
      Object.assign(benchMetrics, benchmark.snapshot.complete ? benchmark.metrics : {});
      state.recordBenchmarkSnapshot({ snapshot: benchmark.snapshot, metrics: benchMetrics });
    }
    stage(progress, opts, "filter", "start");
    sink?.emit({ type: "stage.started", stage: "filter" });
    for (const failure of verified.failures) human?.(`Verifier failed open: ${failure.message}`);
    const posted = state.postedFingerprints(repoKey, opts.number);
    const rejected = state.rejectedFingerprints(repoKey);
    const added = new Map(
      [...input.full_added_lines.entries()].map(([file, lines]) => [file, new Set(lines)]),
    );
    const approvalFindings = [
      ...staticResults.flatMap((result) => result.findings),
      ...risk.findings,
      ...qualifiedCompletion.findings,
    ];
    const equivalenceBaseChargeable =
      review.attempts +
      verified.attempts +
      (documentation?.attempt_costs?.length ?? documentationTasks.completed) +
      gateAttempts() +
      (fixDocumentation?.attempt_costs?.length ?? 0) +
      (fixCheck?.attempts ?? 0) +
      (opts.config.review.walkthrough ? 1 : 0);
    const equivalenceBaseAccounting = cumulativeReviewAccounting();
    const equivalenceAdapter = createEquivalenceExecution({
      runner,
      verified,
      taskCounts,
      base: {
        chargeable: equivalenceBaseChargeable,
        tokens_est:
          review.tokens_est +
          (documentation?.tokens_est ?? 0) +
          gate.tokens_est +
          (fixDocumentation?.tokens_est ?? 0) +
          (fixCheck?.tokens_est ?? 0),
        ...(equivalenceBaseAccounting.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: equivalenceBaseAccounting.tokens_cache_read }),
        attempts:
          review.attempts +
          (documentation?.attempt_costs?.length ?? 0) +
          gateAttempts() +
          (fixDocumentation?.attempt_costs?.length ?? 0) +
          (fixCheck?.attempts ?? 0),
        steps:
          review.steps +
          gateSteps() +
          (documentation?.usage.turns ?? 0) +
          (fixCheck?.steps ?? 0) +
          (fixDocumentation?.usage.turns ?? 0),
      },
      run: {
        id: activeRunId,
        repoKey,
        profile: profile.name,
        chunks: chunks,
        samples: cacheAccounting.tasks_total,
      },
      models,
      prices: opts.config.prices,
      review: opts.config.review,
      repoIgnore: repoConfig?.ignore,
      state,
      sink,
      human,
      observed: () => cumulativeReviewAccounting(verified),
      checkpoint: (value) => {
        failureStats = { ...failureStats, ...value.stats };
        // biome-ignore lint/performance/noDelete: unknown cache aliases must be absent, including inherited checkpoints.
        if (value.stats.cache_detail_complete === false) delete failureStats.cached_input_tokens;
        failureAttempts = value.attempts;
        failureSteps = value.steps;
      },
    });
    const duplicateCheck = await coordinateFindingEquivalence({
      verify: profile.verify,
      eligibility: qualifiedCompletion.equivalenceEligibility ?? new Map(),
      runner,
      model: models.verifier as string,
      signal,
      runOptions: {
        timeoutMs: opts.config.engine.task_timeout_ms,
        variant: profile.verifier_effort,
        telemetry: telemetry(sink),
      },
      ...equivalenceAdapter,
      filter: {
        repoKey,
        cwd: input.cwd,
        findings: approvalFindings,
        posted,
        ...(openByLocation ? { openByLocation } : {}),
        rejected,
        maxInline: opts.config.review.max_inline,
        inlineMinSeverity: opts.config.review.inline_min_severity,
        nitpicks,
        riskReport: risk.report,
        inDiff: (finding) => added.get(finding.file)?.has(finding.line) ?? false,
        learnings,
      },
    });
    const equivalenceCheckpoint = { ...failureStats, duplicate_check: duplicateCheck.stats };
    const equivalenceCostRefusal = refuseObservedCost(
      cumulativeReviewAccounting(verified),
      {
        ...equivalenceCheckpoint,
        ...taskCounts,
        tokens_est:
          review.tokens_est +
          verified.tokens_est +
          (documentation?.tokens_est ?? 0) +
          gate.tokens_est +
          (fixDocumentation?.tokens_est ?? 0) +
          (fixCheck?.tokens_est ?? 0),
      },
      equivalenceBaseChargeable + duplicateCheck.stats.requests,
      taskCounts.planned,
      review.attempts +
        verified.attempts +
        gateAttempts() +
        (documentation?.attempt_costs?.length ?? 0) +
        (fixDocumentation?.attempt_costs?.length ?? 0) +
        (fixCheck?.attempts ?? 0),
      failureSteps,
      true,
    );
    if (equivalenceCostRefusal) return equivalenceCostRefusal;
    const filtered = duplicateCheck.filtered;
    if (duplicateCheck.stats.status === "incomplete") runStatus = "partial";
    human?.(
      `Duplicate checking: ${duplicateCheck.stats.status}; ${duplicateCheck.stats.requests} request(s), ${duplicateCheck.stats.omitted_pairs} omitted pair(s).`,
    );
    stage(progress, opts, "filter", "end");
    sink?.emit({
      type: "stage.completed",
      stage: "filter",
      counts: { findings: filtered.findings.length },
    });
    const unverifiedIds = new Set(
      profile.verify ? [] : verifiedForOutput.findings.map((finding) => finding.id),
    );
    const unverified = filtered.findings.filter((finding) => unverifiedIds.has(finding.id));
    const routed = <T extends Finding>(findings: T[]): T[] =>
      findings.filter((finding) => !unverifiedIds.has(finding.id));
    let plan = buildGithubReviewPlan({
      findings: routed(filtered.findings),
      inline: routed(filtered.inline),
      overflow: routed(filtered.inlineOverflow),
    });
    let walkthroughAbort: unknown;
    const walkthrough = opts.config.review.walkthrough
      ? await (async () => {
          sink.emit({ type: "stage.started", stage: "walkthrough" });
          try {
            const result = await runWalkthrough(
              input,
              runner,
              models.verifier as string,
              wholeComparisonPack(input).text,
              { signal, timeoutMs: opts.config.engine.task_timeout_ms },
            );
            sink.emit({
              type: "stage.completed",
              stage: "walkthrough",
              counts: {
                rows: result.rows?.length ?? 0,
                success: result.note ? 0 : 1,
                failure: result.note ? 1 : 0,
              },
            });
            if (result.note) human?.(result.note);
            return result;
          } catch (error) {
            const partial = partialRun(error);
            if (!partial || (!signal?.aborted && !fatalRunCode(error))) throw error;
            walkthroughAbort = error;
            sink.emit({
              type: "stage.completed",
              stage: "walkthrough",
              counts: { rows: 0, success: 0, failure: 1 },
            });
            return {
              usage: partial.usage,
              attempt_costs: partial.attempt_costs,
              rows: undefined,
              ...(partial.cost_reported === undefined ? {} : { cost_reported: partial.cost_reported }),
              tokens_est: 0,
              attempts: 1,
              usageComplete: false,
              note: "walkthrough omitted: aborted",
            };
          }
        })()
      : undefined;
    const tokens =
      review.tokens_est +
      verified.tokens_est +
      (documentation?.tokens_est ?? 0) +
      (fixDocumentation?.tokens_est ?? 0) +
      (fixCheck?.tokens_est ?? 0) +
      (walkthrough?.tokens_est ?? 0) +
      gate.tokens_est;
    const instances = review.instances ?? [];
    const accounting = aggregateRunCosts(instances, models, opts.config.prices, [
      ...gateStages(),
      ...(profile.verify
        ? [
            {
              name: "verifier",
              model: models.verifier as string,
              usage: verified.usage,
              attempts: verified.attempts,
              usageComplete: verified.usageComplete,
              attempt_costs: verified.attempt_costs,
              ...(verified.cost_reported === undefined ? {} : { costReported: verified.cost_reported }),
            },
            ...(documentation
              ? [
                  {
                    name: "documentation",
                    model: models.verifier as string,
                    usage: documentation.usage,
                    attempts: documentation.attempt_costs?.length ?? documentation.task_counts.completed,
                    usageComplete: documentation.usageComplete,
                    attempt_costs: documentation.attempt_costs,
                    ...(documentation.cost_reported === undefined
                      ? {}
                      : { costReported: documentation.cost_reported }),
                  },
                ]
              : []),
          ]
        : []),
      ...fixCheckStages,
      ...(walkthrough
        ? [
            {
              name: "walkthrough",
              model: models.verifier as string,
              usage: walkthrough.usage,
              attempts: walkthrough.attempts,
              usageComplete: walkthrough.usageComplete,
              attempt_costs: walkthrough.attempt_costs,
              ...(walkthrough.cost_reported === undefined ? {} : { costReported: walkthrough.cost_reported }),
            },
          ]
        : []),
    ]);
    const totalInstances = instances.length;
    const prefix = prefixCache;
    const invalidVerifierLocations = invalidVerifierLocationCounts(verified.dispositions);
    const stats = {
      tokens_est: tokens,
      chunks_reused: cacheAccounting.cache.reused,
      ...accounting,
      ...cacheAccounting,
      cost_usd: accounting.unpriced_models.length ? null : accounting.cost_usd,
      ...(accounting.cache_detail_complete === false
        ? {}
        : { cached_input_tokens: accounting.tokens_cache_read }),
      findings_n: filtered.findings.length,
      task_counts: taskCounts,
      attempts:
        review.attempts +
        verified.attempts +
        (documentation?.attempt_costs?.length ?? 0) +
        (fixDocumentation?.attempt_costs?.length ?? 0) +
        (fixCheck?.attempts ?? 0) +
        gateAttempts() +
        (walkthrough?.attempts ?? 0),
      steps: failureSteps + (walkthrough?.usage.turns ?? 0),
      failures: [
        ...(review.failures ?? []).map((failure) => ({
          stage: `review:${failure.source}`,
          message: failure.message,
        })),
        ...verified.failures.map((failure) => ({ stage: "verify", message: failure.message })),
      ],
      models,
      static_checks: staticChecks,
      ...(prefix.measured ? { prefix_cache_hits: prefix.hits, prefix_cache_measured: prefix.measured } : {}),
      excluded: selection.excluded,
      selection_diagnostics: diagnostics,
      verifier_reused: verified.reused,
      ...(invalidVerifierLocations ? { invalid_verifier_locations: invalidVerifierLocations } : {}),
      ...(profile.verify
        ? {
            unsure_downgraded: qualifiedCompletion.findings.filter(
              (finding) => finding.verdict === "unsure" && finding.severity === "low",
            ).length,
          }
        : {}),
      fix_checks: fixCheck?.fix_checks ?? 0,
      dropped_low: filtered.droppedLow,
      inline_overflow: filtered.inlineOverflow.length,
      ...benchMetrics,
      timed_out: review.instances?.filter((instance) => instance.timed_out === true).length ?? 0,
      finalized_after_cap:
        review.instances?.filter((instance) => instance.finalized_after_cap === true).length ?? 0,
    };
    failureAttempts = stats.attempts;
    failureSteps = stats.steps;
    failureStats = {
      tokens_est: tokens,
      ...(stats.cached_input_tokens === undefined ? {} : { cached_input_tokens: stats.cached_input_tokens }),
      ...accounting,
      findings_n: filtered.findings.length,
      profile: profile.name,
      chunks,
      samples: cacheAccounting.tasks_total,
      chunks_reused: cacheAccounting.cache.reused,
      ...cacheAccounting,
      instances,
      ...(review.skipped ? { skipped: review.skipped } : {}),
      models,
      verifier_reused: verified.reused,
      fix_checks: fixCheck?.fix_checks ?? 0,
      dropped_low: stats.dropped_low,
      inline_overflow: stats.inline_overflow,
      ...(prefix.measured ? { prefix_cache_hits: prefix.hits, prefix_cache_measured: prefix.measured } : {}),
      ...benchMetrics,
      timed_out: review.instances?.filter((instance) => instance.timed_out === true).length ?? 0,
      finalized_after_cap:
        review.instances?.filter((instance) => instance.finalized_after_cap === true).length ?? 0,
    };
    if (fatalRunCode(walkthroughAbort)) {
      failureStats = {
        ...failureStats,
        planned: taskCounts.planned + 1,
        completed: taskCounts.completed + 1,
        successful: taskCounts.successful,
        failed: taskCounts.failed + 1,
      };
    }
    if (walkthroughAbort) throw walkthroughAbort;
    const exitCode = runStatus === "partial" ? 2 : 0;
    const approval = decideApproval({
      mode: opts.config.github.approve,
      status: runStatus,
      findings: approvalFindings,
    });
    const outputStats = {
      ...stats,
      duplicate_check: duplicateCheck.stats,
      ...(approval ? { approval } : {}),
    };
    const finalFixQualification = finalFixDocumentation
      ? qualifyDocumentation(finalFixDocumentation)
      : undefined;
    const finalDocumentation = documentationOutput({
      enabled: opts.config.documentation.enabled,
      findings: filtered.findings,
      scopes: [
        ...(documentationResult && qualified
          ? [
              {
                inventory: documentationResult,
                qualification: qualified,
                findings: filtered.findings,
              },
            ]
          : []),
        ...(finalFixDocumentation && finalFixQualification
          ? [
              {
                inventory: finalFixDocumentation,
                qualification: finalFixQualification,
                findings: finalFixQualification.findings,
              },
            ]
          : []),
      ],
    });
    sink.emit({ type: "documentation.updated", documentation: finalDocumentation });
    // Reuse the author lookup for exact-head freshness; no extra GitHub request.
    const postingInfo = shouldPost ? await provider.prInfo(ref) : undefined;
    const preparedSuggestions = await prepareInlineSuggestions({
      cwd: input.cwd,
      headSha: input.head_sha,
      currentHeadSha: postingInfo?.head_sha ?? input.head_sha,
      inline: plan.inline,
      fullHunks: input.full_hunk_spans ?? new Map(),
      addedLines: input.full_added_lines,
      headBlobs: input.head_blobs ?? null,
    });
    if (preparedSuggestions.diagnostic) diagnostics.push(preparedSuggestions.diagnostic);
    plan = buildGithubReviewPlan({
      findings: routed(filtered.findings),
      inline: plan.inline,
      overflow: plan.overflow,
      suggestions: preparedSuggestions.suggestions,
    });
    const summary = renderPrSummary({
      findings: filtered.findings,
      inline: routed(filtered.inline),
      nitpicks: routed(filtered.nitpicks),
      outsideDiff: routed(filtered.outsideDiff),
      inlineOverflow: routed(filtered.inlineOverflow),
      unverified,
      ...(walkthrough?.rows ? { walkthrough: walkthrough.rows } : {}),
      static: staticResults,
      static_checks: staticChecks,
      diagnostics: [
        ...diagnostics,
        `Duplicate checking: ${duplicateCheck.stats.status}; ${duplicateCheck.stats.requests} request(s), ${duplicateCheck.stats.selected_pairs} selected pair(s), ${duplicateCheck.stats.omitted_pairs} omitted, ${duplicateCheck.stats.merged} merged. ${duplicateCheck.stats.reasons?.join("; ") ?? ""}`,
      ],
      documentation: finalDocumentation,
      footer: {
        enabled: opts.config.output.footer,
        url: opts.config.output.footer_url,
        label: opts.config.output.footer_label,
        runId: runId ?? sinkOptions.runId,
        ...(footerApp ? { app: footerApp } : {}),
      },
      risk: risk.report,
      ...(recall ? { recall } : {}),
      outcomeSuppressed: filtered.suppressedByOutcome.length,
      profile,
      scope: {
        kind: input.scope,
        reason: input.scope_reason,
        scopedFiles: new Set(input.hunks.map((hunk) => hunk.file)).size,
        totalFiles: input.changed_files.length,
      },
      chunks,
      cache: cacheAccounting.cache,
      tasksReused: cacheAccounting.tasks_reused,
      chunksReused: cacheAccounting.cache.reused,
      tasksTotal: cacheAccounting.tasks_total,
      samples: cacheAccounting.tasks_total,
      instances,
      stageUsage: [
        ...(gate.planned
          ? [
              {
                name: "gate",
                model: (models.gate ?? models.classifier) as string,
                usage: gate.usage,
                attempts: gate.task_counts.completed,
              },
            ]
          : []),
        ...(profile.verify
          ? [
              {
                name: "verifier",
                model: models.verifier as string,
                usage: verified.usage,
                attempts: verified.attempts,
              },
            ]
          : []),
        ...(fixCheck
          ? [
              {
                name: "fix-check",
                model: models.verifier as string,
                usage: fixCheck.usage,
                attempts: fixCheck.attempts,
              },
            ]
          : []),
        ...(walkthrough
          ? [
              {
                name: "walkthrough",
                model: models.verifier as string,
                usage: walkthrough.usage,
                attempts: walkthrough.attempts,
              },
            ]
          : []),
      ],
      tokens,
      models,
      prices: opts.config.prices,
      accounting,
      ...(opts.config.review.gate === "on"
        ? { gate: { skipped: gate.skipped, light: gate.light, memoHits: gate.memo_hits } }
        : {}),
      prefixCacheHits: prefix.measured ? prefix.hits : undefined,
      prefixCacheMeasured: prefix.measured || undefined,
      ...(review.skipped ? { skipped: review.skipped } : {}),
      ...(fixCheck
        ? {
            sinceLastReview: {
              fixed: fixCheck.fixed,
              still_open: fixCheck.still_open,
              unsure: fixCheck.unsure,
              new: filtered.findings.length,
              needsALook,
            },
          }
        : {}),
      failures: [
        ...(review.failures ?? []).map((failure) => ({
          stage: `review:${failure.source}`,
          message: failure.message,
        })),
        ...verified.failures.map((failure) => ({ stage: "verify", message: failure.message })),
      ],
      ...(approval ? { approval } : {}),
    });
    stage(progress, opts, "post", "start");
    sink?.emit({ type: "stage.started", stage: "post" });
    if (!shouldPost) {
      const text = [
        dryRunText(filtered.findings, plan.inline.length, plan.overflow.length, profile.verify),
        reusedText(verified.reused),
        opts.fixPrompt
          ? renderFixPrompt({
              repo: repoKey,
              base: input.base_sha,
              head: input.head_sha,
              findings: filtered.findings,
            })
          : undefined,
      ]
        .filter(Boolean)
        .join("\n\n");
      if (outputFormat === "text") out?.(text);
      state.finishRun(runId, {
        status: runStatus,
        ...taskCounts,
        timed_out: stats.timed_out,
        finalized_after_cap: stats.finalized_after_cap,
        tokens_est: tokens,
        ...accounting,
        ...(stats.cached_input_tokens === undefined
          ? {}
          : { cached_input_tokens: stats.cached_input_tokens }),
        findings_n: filtered.findings.length,
        profile: profile.name,
        chunks,
        samples: cacheAccounting.tasks_total,
        chunks_reused: cacheAccounting.cache.reused,
        ...cacheAccounting,
        instances,
        ...(review.skipped ? { skipped: review.skipped } : {}),
        models,
        verifier_reused: verified.reused,
        fix_checks: fixCheck?.fix_checks ?? 0,
        dropped_low: stats.dropped_low,
        inline_overflow: stats.inline_overflow,
        ...(prefix.measured
          ? { prefix_cache_hits: prefix.hits, prefix_cache_measured: prefix.measured }
          : {}),
        ...benchMetrics,
      });
      const final = finalOutput(
        runId,
        "pr",
        repoKey,
        opts.number,
        input,
        profile,
        reviewPlan,
        filtered.findings,
        review.skipped ?? {},
        outputStats,
        exitCode,
        finalDocumentation,
        runStatus,
      );
      if (outputFormat === "json") out?.(serializeFinalJson(final));
      for (const finding of filtered.findings) {
        const ruleText = ruleTextFor(finding);
        const chunkId = completion.attributions.get(finding.id);
        const manifest = chunkId && rerunRefs.get(chunkId);
        const cacheRunId = completion.cacheRuns.get(finding.id);
        sink?.emit({
          type: "finding.added",
          finding,
          ...(ruleText ? { rule_text: ruleText } : {}),
          ...(chunkId && manifest
            ? {
                chunk_id: chunkId,
                manifest_digest: manifest.digest,
              }
            : {}),
          ...(cacheRunId ? { cache_run_id: cacheRunId } : {}),
        });
      }
      sink?.emit({ type: "stage.completed", stage: "post", counts: { posted: 0 } });
      terminalEmitted = true;
      sink?.emit({
        type: "run.completed",
        stats: toOutputStats(outputStats),
        exit_code: exitCode,
        ...(runStatus === "partial" ? { status: runStatus } : {}),
      });
      return {
        exitCode,
        posted: false,
        findings: filtered.findings.length,
        inline: plan.inline.length,
        overflow: plan.overflow.length,
        runId,
        ...(runStatus === "partial" ? { runStatus } : {}),
      };
    }
    const event = await chooseEvent(
      routed(filtered.findings),
      await requestChangesWorkflow(input.cwd),
      postingInfo?.author ?? "",
      provider,
      human,
      opts.config.github.auth,
    );
    // X dispatch belongs to beforeWrite, after read-only posting preparation.
    const result = await provider.postReview(ref, {
      ...(opts.onBeforeReviewPost ? { beforeWrite: () => opts.onBeforeReviewPost?.(input.head_sha) } : {}),
      commitId: input.head_sha,
      event,
      comments: plan.comments,
      summaryMarkdown: summary,
      reviewBody: {
        context: {
          baseSha: input.base_sha,
          headSha: input.head_sha,
          profile: profile.name,
          scope: input.scope ?? "full",
          ...(input.scope_reason !== undefined ? { scopeReason: input.scope_reason } : {}),
          runId: runId ?? sinkOptions.runId,
          status: runStatus,
        },
        findings: plan.inline,
      },
      ...(current?.summary_comment_id ? { existingSummaryId: current.summary_comment_id } : {}),
    });
    const missingPosted: string[] = [];
    const postedFindings: PostedFinding[] = [];
    for (const finding of plan.inline) {
      const comment_id = result.commentIds[finding.fingerprint];
      const blob = input.head_blobs?.get(finding.file);
      const current_blob = blob && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(blob) ? blob : undefined;
      if (comment_id)
        postedFindings.push({
          finding,
          comment_id,
          current_sha: input.head_sha,
          ...(current_blob ? { current_blob } : {}),
        });
      else missingPosted.push(finding.fingerprint);
    }
    if (missingPosted.length > 0)
      human?.(
        `Warning: missing ${missingPosted.length} posted comment ids: ${missingPosted.slice(0, 5).join(", ")}`,
      );
    state.recordSuccessfulPost({
      repo: repoKey,
      pr: opts.number,
      head_sha: input.head_sha,
      summary_comment_id: result.summaryId,
      run_id: runId,
      status: runStatus,
      ...taskCounts,
      timed_out: stats.timed_out,
      finalized_after_cap: stats.finalized_after_cap,
      findings: postedFindings,
      tokens_est: tokens,
      ...(stats.cached_input_tokens === undefined ? {} : { cached_input_tokens: stats.cached_input_tokens }),
      ...accounting,
      static_pending: staticPending,
      profile: profile.name,
      chunks,
      samples: cacheAccounting.tasks_total,
      chunks_reused: cacheAccounting.cache.reused,
      ...cacheAccounting,
      instances,
      ...(review.skipped ? { skipped: review.skipped } : {}),
      summary_markdown: summary,
      fix_checks: fixCheck?.fix_checks ?? 0,
      dropped_low: stats.dropped_low,
      inline_overflow: stats.inline_overflow,
      ...(prefix.measured ? { prefix_cache_hits: prefix.hits, prefix_cache_measured: prefix.measured } : {}),
      continuity: preparedContinuity(input),
    });
    stage(progress, opts, "post", "end");
    await recordMemoryHits(memory, [...new Set(filtered.suppressed.map((item) => item.learning_id))], human);
    human?.(`Posted ${plan.inline.length} inline comments; summary ${result.summaryId}`);
    const final = finalOutput(
      runId,
      "pr",
      repoKey,
      opts.number,
      input,
      profile,
      reviewPlan,
      filtered.findings,
      review.skipped ?? {},
      outputStats,
      exitCode,
      finalDocumentation,
      runStatus,
    );
    if (outputFormat === "json") out?.(serializeFinalJson(final));
    for (const finding of filtered.findings) {
      const ruleText = ruleTextFor(finding);
      const chunkId = completion.attributions.get(finding.id);
      const manifest = chunkId && rerunRefs.get(chunkId);
      const cacheRunId = completion.cacheRuns.get(finding.id);
      sink?.emit({
        type: "finding.added",
        finding,
        ...(ruleText ? { rule_text: ruleText } : {}),
        ...(chunkId && manifest
          ? {
              chunk_id: chunkId,
              manifest_digest: manifest.digest,
            }
          : {}),
        ...(cacheRunId ? { cache_run_id: cacheRunId } : {}),
      });
    }
    sink?.emit({ type: "stage.completed", stage: "post", counts: { posted: plan.inline.length } });
    terminalEmitted = true;
    sink?.emit({
      type: "run.completed",
      stats: toOutputStats(outputStats),
      exit_code: exitCode,
      ...(runStatus === "partial" ? { status: runStatus } : {}),
    });
    return {
      exitCode,
      posted: true,
      findings: filtered.findings.length,
      inline: plan.inline.length,
      overflow: plan.overflow.length,
      runId,
      ...(runStatus === "partial" ? { runStatus } : {}),
    };
  } catch (error) {
    const status = isAbort(error, opts.signal ?? lifecycle?.signal) ? "aborted" : "failed";
    const gateFailure = partialGate(error)?.failure;
    const failure =
      gateFailure ??
      (fatalRunCode(error) ? (partialReview(error)?.failure ?? partialVerify(error)?.failure) : undefined);
    const taskCounts = failureStats
      ? {
          planned: failureStats.planned ?? plannedRuns,
          completed: failureStats.completed ?? 0,
          successful: failureStats.successful ?? 0,
          failed: failureStats.failed ?? 0,
        }
      : { planned: plannedRuns, completed: 0, successful: 0, failed: 0 };
    const terminalStats = toOutputStats({
      ...(failureStats ??
        (prefixCache?.measured
          ? {
              ...emptyStats(cacheAccounting),
              prefix_cache_hits: prefixCache.hits,
              prefix_cache_measured: prefixCache.measured,
            }
          : emptyStats(cacheAccounting))),
      ...(!modelExecutionStarted ? noModelAccounting : {}),
      task_counts: taskCounts,
      attempts: failureAttempts,
      steps: failureSteps,
      static_checks: staticChecks,
    });
    if (sink && !terminalEmitted) {
      try {
        if (!runStarted && (planned || status === "failed")) emitStarted?.();
        if (runStarted) {
          terminalEmitted = true;
          sink.emit({
            type: "run.failed",
            ...(failure ? { failure } : {}),
            ...(status === "aborted" ? { status } : {}),
            error: bound(
              status === "aborted" ? abortMessage(error, opts.signal ?? lifecycle?.signal) : message(error),
            ),
            stats: terminalStats,
          });
        }
      } catch (sinkError) {
        human?.(`Failed to emit terminal event: ${bound(message(sinkError))}`);
      }
    }
    if (
      runId &&
      !isAbort(error, opts.signal ?? lifecycle?.signal) &&
      typeof state.getRun === "function" &&
      state.getRun(runId)?.status === "running"
    ) {
      try {
        state.finishRun(runId, {
          ...(failureStats ?? taskCounts),
          ...(!modelExecutionStarted ? noModelAccounting : {}),
          status: "failed",
        });
      } catch (persistenceError) {
        human?.(`State DB failure accounting persistence failed: ${bound(message(persistenceError))}`);
      }
    }
    throw status === "aborted" ? ((opts.signal ?? lifecycle?.signal)?.reason ?? error) : error;
  } finally {
    try {
      // A pipeline can turn a rejected dispatch into a partial result rather than
      // throwing. The innermost execution hook is authoritative zero-spend proof;
      // release incomplete preparation/checkpoint accounting even on that path.
      if (runId && !modelExecutionStarted && typeof state.getRun === "function") {
        const current = state.getRun(runId);
        if (current && current.status !== "running")
          state.finishRun(runId, { ...noModelAccounting, cost_components: {}, status: current.status });
      }
      if (
        runId &&
        typeof state.getRun === "function" &&
        typeof state.abortRun === "function" &&
        state.getRun(runId)?.status === "running"
      )
        state.abortRun(runId, {
          ...(failureStats ?? {}),
          ...(!modelExecutionStarted ? noModelAccounting : {}),
          ...(prefixCache?.measured
            ? { prefix_cache_hits: prefixCache.hits, prefix_cache_measured: prefixCache.measured }
            : {}),
        });
    } catch (finalizationError) {
      try {
        (human ?? opts.stderr ?? console.error)(
          `Run finalization failed: ${bound(message(finalizationError))}`,
        );
      } catch {
        // Diagnostics are best-effort; preserve the review error and continue cleanup.
      }
    }
    try {
      if (prSnapshot?.status === "ready") {
        const artifacts = await prSnapshot.binding.dispose();
        for (const artifact of artifacts)
          cleanupWarning(`GitNexus snapshot retained artifact: ${bound(artifact)}`);
      }
    } catch (error) {
      cleanupWarning(`GitNexus snapshot cleanup failed: ${bound(message(error))}`);
    } finally {
      try {
        await input?.cleanup();
      } catch (error) {
        cleanupWarning(`Cleanup failed: ${bound(message(error))}`);
      } finally {
        try {
          lifecycle?.dispose();
        } catch (error) {
          cleanupWarning(`Signal cleanup failed: ${bound(message(error))}`);
        } finally {
          if (ownsState) {
            try {
              state.close();
            } catch (error) {
              cleanupWarning(`State cleanup failed: ${bound(message(error))}`);
            }
          }
        }
      }
    }
  }
}
export function planText(
  profile: string,
  reason: string,
  plan: {
    chunks: number;
    reviewers: string[];
    runnable: readonly { reviewer: string }[];
    reviewRuns: number;
  },
  scope:
    | {
        kind: "full" | "incremental";
        reason?: string | undefined;
        scopedFiles: number;
        totalFiles: number;
      }
    | undefined,
  cap = "cap: varies",
  verify = true,
): string {
  const taskCounts = new Map<string, number>();
  for (const task of plan.runnable) taskCounts.set(task.reviewer, (taskCounts.get(task.reviewer) ?? 0) + 1);
  const tasks = [...taskCounts].map(([reviewer, count]) => `${reviewer} ${count}`).join(", ") || "none";
  const scopeText = scope
    ? `, scope ${scope.kind} (${scope.reason ?? "unknown"}): ${scope.scopedFiles} of ${scope.totalFiles} files`
    : "";
  return `Plan: profile ${profile} (${reason})${scopeText}, ${plan.chunks} chunks, ${plan.reviewers.length} reviewers, routed tasks: ${tasks}, ${cap} → ${plan.reviewRuns} review runs${verify ? " + verify" : ""}`;
}

export function plannedPollTip(chunks: number): string | undefined {
  return chunks > 20 ? "tip: enable poll for per-push reviews" : undefined;
}
function stage(
  progress: ((text: string) => void) | undefined,
  opts: PrReviewOptions,
  name: string,
  event: "start" | "end",
): void {
  if (opts.quiet) return;
  progress?.(`Stage ${name} ${event}`);
}
function formatProgress(progress: {
  stage: string;
  completed: number;
  total: number;
  reviewer: string;
  chunk: number;
  sample: number;
  duration_ms: number;
  findings_n: number;
  tokens_est: number;
  remaining_est_ms: number;
}): string {
  return `[${progress.completed}/${progress.total}] ${progress.reviewer} chunk ${progress.chunk} sample ${progress.sample} · ${Math.round(progress.duration_ms / 1000)}s · ${progress.findings_n} findings · est ${Math.round(progress.remaining_est_ms / 1000)}s left`;
}

export async function chooseEvent(
  findings: Finding[],
  requestChanges: boolean,
  author: string,
  provider: VcsProvider,
  stdout?: (text: string) => void,
  authMode: Config["github"]["auth"] = "gh",
): Promise<"COMMENT" | "REQUEST_CHANGES"> {
  if (!requestChanges || !findings.some((f) => f.severity === "critical" || f.severity === "high"))
    return "COMMENT";
  if (authMode === "app") return "REQUEST_CHANGES";
  try {
    return normalizeLogin(await provider.currentUser()) === normalizeLogin(author)
      ? "COMMENT"
      : "REQUEST_CHANGES";
  } catch (error) {
    stdout?.(`Downgraded to COMMENT: could not determine current GitHub user (${message(error)})`);
    return "COMMENT";
  }
}

function outputPlan(plan: {
  chunks: number;
  reviewers: Reviewer[];
  samples: ReviewerSamples;
  reviewRuns: number;
}): OutputPlan {
  return {
    chunks: plan.chunks,
    reviewers: plan.reviewers,
    samples: plan.samples,
    review_runs: plan.reviewRuns,
  };
}

function finalOutput(
  id: string,
  mode: "pr",
  repo: string,
  pr: number,
  input: PreparedPrInput,
  profile: { name: string; reason: string },
  plan: { chunks: number; reviewers: Reviewer[]; samples: ReviewerSamples; reviewRuns: number },
  findings: Finding[],
  skipped: ReviewerSkippedStats,
  stats: OutputStats,
  exitCode: number,
  documentation?: DocumentationOutput,
  status?: "completed" | "partial",
): FinalJsonOutput {
  return {
    run: { id, mode, repo, pr, base_sha: input.base_sha, head_sha: input.head_sha },
    profile: { name: profile.name, reason: profile.reason },
    plan: outputPlan(plan),
    findings,
    skipped,
    stats,
    exit_code: exitCode,
    ...(status === "partial" ? { status } : {}),
    ...(documentation ? { documentation } : {}),
  };
}

function telemetry(sink: JsonEventSink | undefined) {
  if (!sink) return undefined;
  return {
    onRetry: (event: { agent: string; attempt: number; reason: string }) =>
      sink.emit({
        type: "retry",
        reviewer: outputReviewer(event.agent),
        attempt: event.attempt,
        reason: event.reason,
      }),
    onHeartbeat: (event: { agent: string; attempt: number; elapsed_ms: number }) =>
      sink.emit({
        type: "heartbeat",
        reviewer: outputReviewer(event.agent),
        elapsed_ms: event.elapsed_ms,
      }),
  };
}

function outputReviewer(agent: string): Reviewer | "verifier" {
  return agent === "correctness" ||
    agent === "guidelines" ||
    agent === "security" ||
    agent === "maintainability"
    ? agent
    : "verifier";
}

function logRecall(
  recall: Awaited<ReturnType<typeof runRecallStage>>,
  stdout?: (text: string) => void,
): void {
  if (!recall || recall.status === "ok") return;
  stdout?.(`Memory ${recall.status}: ${recall.notes.map(bound).join("; ")}`);
}
function logSkipped(skipped: ReviewerSkippedStats | undefined, stdout?: (text: string) => void): void {
  const count = skipped?.guidelines ?? 0;
  if (count > 0) stdout?.(`Reviewer guidelines skipped: ${count}`);
}
function selectionText(excluded: Array<{ file: string; source: string }>, diagnostics: string[]): string {
  return [
    ...excluded.map((item) => `Excluded ${item.file} by ${item.source}`),
    ...diagnostics.map((item) => `Selection diagnostic: ${bound(item)}`),
  ].join("\n");
}
function filterLineMap(value: Map<string, number[]>, kept: string[]): Map<string, number[]> {
  const keep = new Set(kept);
  return new Map([...value.entries()].filter(([file]) => keep.has(file)));
}
function dryRunText(findings: Finding[], inline: number, overflow: number, verify = true): string {
  return [
    `Dry run: ${findings.length} findings (${inline} inline, ${overflow} summary).`,
    ...(verify ? [] : ["Review findings are unverified because verifier is disabled."]),
    ...findings.map((f) => `${f.severity} ${f.file}:${f.line} ${f.title}${renderVerifierUncertainty(f)}`),
  ].join("\n");
}
function reusedText(count: number): string {
  return count > 0 ? `Verifier memo reused: ${count}` : "";
}
async function repoConfigFor(config: Config, repo: string) {
  for (const item of config.repos) {
    if ((await canonicalPath(expandPath(item.path))) === repo) return item;
  }
  return undefined;
}
async function loadLearnings(
  provided: LearningStore | undefined,
  mode: "user" | "repo" | undefined,
  repoKey: string,
  repo: string,
  stdout?: (text: string) => void,
) {
  try {
    const store = provided ?? LearningStore.forRepo(mode ?? "user", repoKey, repo);
    const loaded = await store.load();
    for (const diagnostic of loaded.diagnostics) stdout?.(`Learning ignored: ${bound(diagnostic)}`);
    return { store, ...loaded };
  } catch (error) {
    stdout?.(`Learning load failed open: ${bound(message(error))}`);
    return { store: undefined, learnings: [], diagnostics: [] };
  }
}
async function repoConfigPost(config: Config, repo: string): Promise<boolean> {
  return (await repoConfigFor(config, repo))?.post ?? false;
}
async function recordMemoryHits(
  memory: MemoryProvider,
  ids: string[],
  stdout?: (text: string) => void,
): Promise<void> {
  for (const id of ids) {
    try {
      await memory.recordHit("", id);
    } catch (error) {
      stdout?.(`Learning hit update failed: ${bound(message(error))}`);
    }
  }
}
export async function requestChangesWorkflow(cwd: string): Promise<boolean> {
  try {
    const config = await resolveRepoConfig(".revu.yaml", async (path) => {
      const file = Bun.file(resolve(cwd, path));
      return (await file.exists()) ? file.text() : undefined;
    });
    const value = parse(config?.text ?? "") as { reviews?: { request_changes_workflow?: unknown } } | null;
    return value?.reviews?.request_changes_workflow === true;
  } catch {
    return false;
  }
}
async function remoteRepo(repo: string): Promise<string> {
  return parseGithubOrigin(await git(repo, ["config", "--get", "remote.origin.url"]));
}
function normalizeLogin(value: string): string {
  return value.trim().toLowerCase();
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function abortMessage(error: unknown, signal?: AbortSignal): string {
  return message(signal?.reason ?? (error instanceof Error ? error.cause : undefined) ?? error);
}
function bound(value: string): string {
  return value.length > 300 ? `${value.slice(0, 300)}…` : value;
}
function emptyStats(cacheAccounting?: CacheAccounting): OutputStats {
  return {
    tokens_est: 0,
    chunks_reused: cacheAccounting?.cache.reused ?? 0,
    ...(cacheAccounting ?? {}),
    findings_n: 0,
  };
}
function isAbort(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === "AbortError";
}
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
}

async function validateDirectSignatures(
  runner: Runner,
  pairs: readonly (readonly [string, string])[],
): Promise<void> {
  const unique = new Set(pairs.map(([model, agent]) => `${model}\0${agent}`));
  for (const pair of unique) {
    const [model, agent] = pair.split("\0");
    if (runner.name === "direct" && !(await runner.signature?.(model, agent)))
      throw new Error(`direct runner signature unavailable for ${agent} model ${model}; ${DIRECT_MIGRATION}`);
  }
}

async function verifierMemoModel(runner: Runner, model: string): Promise<string | undefined> {
  const signature = await runner.signature?.(model, "verifier");
  return signature
    ? createHash("sha256")
        .update(JSON.stringify([model, signature]))
        .digest("hex")
    : undefined;
}
