import { createHash, randomUUID } from "node:crypto";
import { captureBenchmarkSnapshot } from "../bench/snapshot.ts";
import { type Config, DIRECT_MIGRATION, defaultConfigDir, resolveRepoRuntimeConfig } from "../config.ts";
import type { ContextProvider } from "../context/provider.ts";
import { qmdEvidence } from "../context/qmd.ts";
import { aggregateRunCosts, calculateCost, realSpendCost } from "../cost.ts";
import { estimatedMeteredReviewCost, selectCostGuard } from "../cost-guard.ts";
import { Context7DocumentationProvider } from "../documentation.ts";
import {
  type ReviewChunk,
  buildRecordedRunInput,
  type chunkRerunManifestV3,
  chunkReviewInput,
  recordedRunInputRef,
  rerunManifestV3Digest,
} from "../input/chunk.ts";
import {
  addDocsContractEstimate,
  appendDocsContract,
  docsContractOwns,
  docsContractSurcharge,
  selectDocsContract,
} from "../input/docs-contract.ts";
import { gateChunkDocumentationFinding, prepareChunkDocumentation } from "../input/docs-drift.ts";
import {
  type PreparedReviewInput,
  captureRecordedSnapshot,
  enrichCallerContext,
  git,
  loadReviewedSources,
  prepareAllChangesInput,
  prepareBranchInput,
  prepareCommitInput,
  prepareStagedInput,
} from "../input/git.ts";
import { effectiveToolReadBudget, wholeComparisonPack } from "../input/pack.ts";
import { type ScanInput, prepareScanInput, scanReviewChunks } from "../input/scan.ts";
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
import { hasAtOrAbove, renderTerminal, writeMarkdownReport } from "../output/report.ts";
import { renderCacheDiagnostic, renderPrefixCacheDiagnostic } from "../output/summary.ts";
import { canonicalPath, expandPath, parseGithubOrigin } from "../path.ts";
import { optionalEquivalenceReservation, postReviewRunCount } from "../plan-guard.ts";
import { exceedsSourceSampleThreshold, matchingSecurityPaths, resolveProfile } from "../profile.ts";
import { buildContextProvider, buildMemoryProvider, buildTuiHitFilter } from "../providers.ts";
import { coderabbitNitpicks, matchRulesWithDiagnostics } from "../rules/coderabbit.ts";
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
import {
  documentationInventoryTaskCount,
  partialDocumentationInventory,
  qualifyDocumentation,
  runDocumentationInventory,
} from "../stages/documentation.ts";
import { filterFindings } from "../stages/filter.ts";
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
import {
  type StaticRunner,
  type StaticRunnerKind,
  type StaticStageOptions,
  hasFailedBuiltin,
  projectStaticChecks,
  runStaticStage,
} from "../stages/static.ts";
import {
  invalidVerifierLocationCounts,
  partialVerify,
  runVerifyStage,
  skipVerifyStage,
} from "../stages/verify.ts";
import { runWalkthrough } from "../stages/walkthrough.ts";
import { type BenchmarkMetrics, StateDb, defaultStatePath } from "../state/db.ts";
import { trustedGitNexusConfig } from "../tools/policy.ts";
import type {
  CacheAccounting,
  Finding,
  ModelStats,
  ReviewInput,
  Reviewer,
  ReviewerSamples,
  ReviewerSkippedStats,
  Severity,
} from "../types.ts";
import {
  coordinateFindingEquivalence,
  createEquivalenceExecution,
  freshEquivalenceEligibility,
} from "./finding-equivalence.ts";
import { resolveLearningContext } from "./learning-context.ts";
import {
  completeLocalCache,
  documentationContributors,
  mergeDocumentation,
  persistLocalCache,
  prepareLocalCache,
  withVerifiedDocumentation,
} from "./local-cache.ts";
import { withLegacyLocalLearnings } from "./local-learnings.ts";
import { localReviewRoot } from "./local-repo.ts";
import { completeRun } from "./run-completion.ts";

export interface ScanPersistContext {
  runId: string;
  repo: string;
  head: string;
  files: readonly string[];
  exclusions: readonly ScanInput["exclusions"][number][];
  findings: readonly Finding[];
  complete: boolean;
  reportPath: string;
  state: StateDb;
  now: () => string;
  signal?: AbortSignal;
}

export interface ScanPersistOutcome {
  issues?: { failed: number; diagnostics: string[] };
}
export interface LocalReviewOptions {
  mode: "branch" | "staged" | "commit" | "changes" | "scan";
  ref?: string;
  repo?: string;
  failOn?: string;
  profile?: string | undefined;
  runner?: Runner;
  context?: ContextProvider;
  staticRunner?: (kind: StaticRunnerKind) => StaticRunner;
  /** Test-only transport seam; trusted checks always come from config. */
  staticOptions?: Pick<StaticStageOptions, "osvTransport">;
  learningStore?: LearningStore;
  recallClient?: RecallClientConfig;
  devBankId?: string;
  force?: boolean;
  fresh?: boolean;
  noCache?: boolean;
  quiet?: boolean;
  outputFormat?: OutputFormat;
  fixPrompt?: boolean;
  /** Opt-in private reviewer application prompts; CLI, scan and TUI callers default off. */
  debugArtifacts?: boolean;
  prompt?: string;
  modelOverrides?: Partial<ModelStats> | undefined;
  runId?: string;
  now?: () => string;
  signal?: AbortSignal;
  preparedInput?: PreparedReviewInput;
  exactChunks?: ReviewChunk[];
  /** Explicit branch-local bounded documentation-contract correctness coverage; default off. */
  docsContract?: boolean;
  state?: StateDb;
  decisionClient?: DecisionClient;
  onScanPersist?: (context: ScanPersistContext) => Promise<ScanPersistOutcome | undefined>;
  /** Dedicated local modes that must not open the user state DB. */
  noState?: boolean;
  config: Config;
  configDir?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}
export interface LocalReviewResult {
  exitCode: number;
  reportPath: string;
  findings: number;
  plannedRuns?: number;
  maxPlannedRuns?: number;
  text?: string;
  jsonOutput?: unknown;
  runStatus?: "completed" | "partial";
}

export async function runLocalReview(opts: LocalReviewOptions): Promise<LocalReviewResult> {
  if (opts.docsContract && (opts.mode !== "branch" || opts.exactChunks))
    throw new Error("docsContract supports branch mode without exactChunks only");
  const reportRepo = expandPath(opts.repo ?? process.cwd());
  const repo = await canonicalPath(reportRepo);
  const failOn = parseSeverity(opts.failOn);
  const outputFormat = opts.outputFormat ?? "text";
  const runId = opts.runId ?? randomUUID();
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
        runId,
        now: opts.now,
        write: outputFormat === "stream-json" ? (line: string) => out?.(line) : () => undefined,
      }
    : { runId, write: outputFormat === "stream-json" ? (line: string) => out?.(line) : () => undefined };
  const sink = new JsonEventSink({ ...sinkOptions, warn: (message) => opts.stderr?.(message) });
  let runStarted = false;
  const pendingGateEvents: Parameters<JsonEventSink["emit"]>[0][] = [];
  const emitGateEvent = (event: Parameters<JsonEventSink["emit"]>[0]) => {
    if (runStarted) sink.emit(event);
    else pendingGateEvents.push(event);
  };
  let planned = false;
  let emitStarted: (() => void) | undefined;
  let input!: PreparedReviewInput;
  let lifecycle: ReturnType<typeof runSignalLifecycle> | undefined;
  let ownedState: StateDb | undefined;
  let state: StateDb | undefined;
  let terminalEmitted = false;
  let activeSignal: AbortSignal | undefined;
  lifecycle = opts.signal ? undefined : runSignalLifecycle();
  activeSignal = opts.signal ?? lifecycle?.signal;
  throwIfAborted(activeSignal);
  let cacheAccounting: CacheAccounting = {
    cache: { status: "off", reason: "not started", reused: 0, total: 0 },
    tasks_reused: 0,
    tasks_total: 0,
  };
  let prefixCache: ReturnType<typeof prefixCacheMeasurement> | undefined;
  let plannedChunks = 0;
  let plannedRuns = 0;
  // Only control flow before the first model-capable stage proves zero spend.
  const noModelAccounting = aggregateRunCosts([], {}, opts.config.prices, []);
  let modelExecutionStarted = false;
  let failureStats: Parameters<StateDb["finishRun"]>[1] | undefined;
  let documentationTasks = { planned: 0, completed: 0, successful: 0, failed: 0 };
  let documentation: Awaited<ReturnType<typeof runDocumentationInventory>> | undefined;
  let staticChecks: ReturnType<typeof projectStaticChecks> = [];
  let builtinStaticFailed = false;
  let gateAccounting: ReturnType<typeof aggregateRunCosts> | undefined;
  let gate: GateResult = emptyGatePlan();
  const gateAttempts = () => gate.task_counts.completed;
  const gateSteps = () => gate.usage.turns;
  let failureAttempts = 0;
  let failureSteps = 0;
  try {
    const identityRoot = opts.mode === "scan" ? repo : await localReviewRoot(repo).catch(() => repo);
    const repoKey = await safeRepoKey(identityRoot);
    const configuredRepo = await repoConfigFor(opts.config, repo);
    const runtime = await resolveRepoRuntimeConfig(opts.config, configuredRepo, repo);
    for (const diagnostic of runtime.diagnostics) human?.(diagnostic);
    const repoConfig = runtime.repo;
    if (!opts.noState) {
      try {
        state = opts.state;
        if (!state) {
          ownedState = await StateDb.open();
          state = ownedState;
        }
        if (state) {
          sink.setPersistence((event) => state?.appendOutputEvent(event));
          state.startRun({
            id: runId,
            repo: repoKey,
            mode:
              opts.mode === "commit"
                ? "commit"
                : opts.mode === "scan"
                  ? "scan"
                  : opts.mode === "staged"
                    ? "staged"
                    : "branch",
            pid: process.pid,
          });
        }
      } catch (error) {
        human?.(`State DB unavailable; cost guard and verifier memo disabled: ${message(error)}`);
        state = undefined;
      }
    }
    emitStarted = () => {
      if (runStarted) return;
      sink.emit({
        type: "run.started",
        mode: opts.mode,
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
      for (const event of pendingGateEvents.splice(0)) sink.emit(event);
    };
    const initialDocumentation = documentationOutput({
      enabled: opts.config.documentation.enabled,
      findings: [],
    });
    const originalInput = opts.preparedInput ?? (await prepareLocalInput(repo, opts));
    input = opts.prompt ? { ...originalInput, author_instructions: opts.prompt } : originalInput;
    if (opts.mode === "scan" && (input.mode !== "scan" || !("files" in input) || !("exclusions" in input)))
      throw new Error("invalid scan input");
    const originalForGuards = input;
    const resolvedCustomAgents = await resolveCustomAgents(repoConfig?.agents ?? [], input.cwd);
    for (const diagnostic of resolvedCustomAgents.diagnostics)
      human?.(`Custom agent ${diagnostic.name} skipped: ${diagnostic.message}`);
    const nitpicks =
      repoConfig?.nitpicks ?? (await coderabbitNitpicks(input.cwd)) ?? opts.config.review.nitpicks;
    const selected = await selectReviewInput(input, {
      reviewIgnore: opts.config.review.ignore,
      ...(repoConfig?.ignore ? { repoIgnore: repoConfig.ignore } : {}),
      ...(repoConfig?.full_hunks ? { fullHunks: repoConfig.full_hunks } : {}),
    });
    const selection =
      opts.mode !== "scan"
        ? selected
        : {
            ...selected,
            excluded: [
              ...new Map(
                [
                  ...selected.excluded,
                  ...(input as ScanInput).exclusions.map(({ file, reason }) => ({
                    file,
                    source: `scan:${reason}`,
                  })),
                ].map((item) => [item.file, item]),
              ).values(),
            ].sort((a, b) => Buffer.compare(Buffer.from(a.file), Buffer.from(b.file))),
          };
    input = { ...input, ...selection.input };
    const learningContext =
      opts.mode === "scan" || opts.learningStore
        ? undefined
        : await resolveLearningContext({ config: opts.config, cwd: repo, repoKey, gitRootPatterns: true });
    const learningMode = learningContext?.learningMode ?? repoConfig?.learnings ?? "user";
    let memory = buildMemoryProvider(
      opts.config,
      repoKey,
      identityRoot,
      { learnings: learningMode },
      {
        ...(opts.learningStore
          ? { learningStore: opts.learningStore }
          : learningContext
            ? { learningStore: learningContext.store }
            : {}),
        ...(human ? { warn: human } : {}),
        ...(state ? { state } : {}),
      },
    );
    if (opts.mode !== "scan" && repoKey.startsWith("local/") && !opts.learningStore) {
      memory = await withLegacyLocalLearnings(memory, identityRoot, repo, learningMode);
    }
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
    const context = opts.context ?? buildContextProvider(opts.config);
    const trustedGitNexus = context.name === "gitnexus" ? trustedGitNexusConfig(repo) : undefined;
    const runner =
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
    const emptyRisk = { report: { entries: [], summary: "", status: "ok" as const }, findings: [] };
    const emptyProfile = resolveProfile({
      config: opts.config,
      repo: repoConfig,
      cliProfile: opts.profile,
      risk: emptyRisk.report,
      explicitReviewOverrides: opts.config.review_explicit_overrides,
      input: originalForGuards,
    });
    const promptLearnings = await memory.matchLearnings(repoKey, input.changed_files);
    const trivial = await detectTrivialChange(originalForGuards, {
      mode: opts.mode,
      baseSha: originalForGuards.base_sha,
      headSha: originalForGuards.head_sha,
    });
    stage(progress, opts, "risk", "start");
    const risk = trivial.reason
      ? emptyRisk
      : await runRiskStage(input, context, { classifications: selection.classifications });
    stage(progress, opts, "risk", "end");
    const linked = repoConfig?.linked ?? [];
    const linkedEvidence =
      !trivial.reason && linked.length > 0
        ? await runLinkedStage(input, context, linked, activeSignal)
        : undefined;
    for (const diagnostic of linkedEvidence?.diagnostics ?? []) human?.(`Linked: ${diagnostic}`);
    const profile = resolveProfile({
      config: opts.config,
      repo: repoConfig,
      cliProfile: opts.profile,
      risk: risk.report,
      provider: context.name,
      explicitReviewOverrides: opts.config.review_explicit_overrides,
      input: originalForGuards,
    });
    const activeReviewers = profile.reviewers.map((source) => ({
      source,
      model: modelForReviewer(source, models, profile, opts.modelOverrides ?? {}),
      variant: opts.config.review.reviewer_effort[source],
      required: source === "correctness",
    }));
    const contractReviewer = activeReviewers.find((reviewer) => reviewer.source === "correctness");
    if (opts.docsContract && !contractReviewer)
      throw new Error("docsContract requires active correctness reviewer");
    const docsContract = opts.docsContract
      ? await selectDocsContract(input, selection.classifications)
      : undefined;
    if (docsContract?.claims.length && !state)
      throw new Error("docsContract requires recorded chunk inventory storage");
    const customAgents: CustomAgentReviewOptions | undefined = resolvedCustomAgents.agents.length
      ? {
          agents: resolvedCustomAgents.agents,
          reviewer: {
            source: "guidelines",
            model: modelForReviewer("guidelines", models, profile, opts.modelOverrides ?? {}),
            variant: opts.config.review.reviewer_effort.guidelines,
          },
        }
      : undefined;
    const largeSourceReview =
      opts.mode !== "scan" && exceedsSourceSampleThreshold(input, selection.classifications, profile);
    const reviewRouting = {
      reviewTests: profile.review_tests ?? "cheap",
      correctnessTestsModel:
        profile.correctness_model === "correctness_tests"
          ? modelForReviewer("correctness", models, profile, opts.modelOverrides ?? {})
          : (models.correctness_tests as string),
      singleSampleCorrectness: opts.mode === "scan" || largeSourceReview,
      largePr: largeSourceReview,
      secondSample: opts.config.review.second_sample,
      risk: trivial.reason ? undefined : risk.report,
      securityPaths: matchingSecurityPaths(repoConfig?.security_paths ?? [], input.changed_files),
      securityMode: opts.config.review.security_mode,
    };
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
          calibration: opts.noState
            ? []
            : await readDecisionCalibration(opts.configDir ?? defaultConfigDir()),
          ...(state ? { recorder: state } : {}),
          repo: repoKey,
          runId,
          ...(human ? { warn: human } : {}),
        })
      : undefined;
    const gateEnabled = opts.config.review.gate !== "off" || opts.config.decisions.gate.mode !== "off";
    const gateModel = (models.gate ?? models.classifier) as string;
    const onGateBatchComplete: NonNullable<Parameters<typeof executeGate>[1]["onBatchComplete"]> = (
      event,
    ) => {
      if (!opts.quiet)
        progress?.(`gate ${event.index}/${event.total} ${event.failed ? "failed" : "completed"}`);
      emitGateEvent({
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
            model: gateModel,
            usage: event.usage,
            attempts: 1,
            usageComplete: event.usageComplete,
            attempt_costs: event.attempt_costs,
          },
          opts.config.prices,
        ),
        tokens_est: event.tokens_est,
        remaining_est_ms: 0,
        model: gateModel,
        classification: "gate",
      });
    };
    const usesCorrectnessTestsModel =
      activeReviewers.some(({ source }) => source === "correctness") &&
      (reviewRouting.reviewTests === "cheap" || opts.config.review.gate !== "off");
    const requiredModelRoutes = [
      ...activeReviewers.map(({ model }) => [model, "reviewer"] as const),
      ...(usesCorrectnessTestsModel ? [[reviewRouting.correctnessTestsModel, "reviewer"] as const] : []),
      ...(profile.verify || opts.config.review.walkthrough
        ? [[models.verifier as string, "verifier"] as const]
        : []),
      ...(opts.config.review.gate !== "off" ? [[gateModel, "gate"] as const] : []),
    ];
    if (!trivial.reason || opts.force) {
      try {
        const admissionModels = [
          ...requiredModelRoutes.map(([model]) => model),
          ...(resolvedCustomAgents.agents.length ? [models.guidelines as string] : []),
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
        const results = await runStaticStage(repoConfig?.static ?? [], input, opts.staticRunner, {
          checks: opts.config.checks,
          builtinInput: originalForGuards,
          ...(opts.staticOptions?.osvTransport ? { osvTransport: opts.staticOptions.osvTransport } : {}),
          ...(activeSignal ? { signal: activeSignal } : {}),
        });
        staticChecks = projectStaticChecks(results);
        throw error;
      }
    }
    await validateDirectSignatures(runner, requiredModelRoutes);
    const gateSignature =
      opts.noState || opts.config.review.gate === "off"
        ? null
        : ((await runner.signature?.(gateModel, "gate")) ?? null);
    const gatePlan = gateEnabled
      ? await planGate({
          mode: opts.config.review.gate,
          profile: profile.name,
          force: opts.force ?? false,
          repo: repoKey,
          model: gateModel,
          store: state ?? { lookupGateVerdict: () => null, upsertGateVerdict: () => undefined },
          available: gateSignature !== null,
          engineSignature: gateSignature,
          ...(decision ? { decision, decisionThreshold: opts.config.decisions.gate.threshold } : {}),
          ...(activeSignal ? { signal: activeSignal } : {}),
          files:
            !opts.force && trivial.reason
              ? []
              : gateFiles({
                  paths: input.changed_files,
                  hunks: input.hunks,
                  classifications: selection.classifications,
                  ...(input.head_blobs ? { blobs: input.head_blobs } : {}),
                  risk: risk.report.entries,
                  rules,
                  securityPaths: matchingSecurityPaths(repoConfig?.security_paths ?? [], input.changed_files),
                  newFiles: new Set(
                    input.prepared_changes
                      ?.flatMap((change) => (change.status === "added" ? [change.newPath] : []))
                      .filter((path): path is string => !!path) ?? [],
                  ),
                }),
        })
      : emptyGatePlan();
    gate = gatePlan;
    const persistGate = () =>
      state?.replaceGateRunDecisions(
        runId,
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
      (opts.mode === "scan"
        ? scanReviewChunks(
            input as ScanInput,
            { maxFiles: profile.chunk_max_files, maxDiffLines: profile.chunk_max_lines },
            gateActive ? gateTreatments : undefined,
          )
        : await enrichCallerContext(
            input,
            chunkReviewInput(
              input,
              rules,
              { maxFiles: profile.chunk_max_files, maxDiffLines: profile.chunk_max_lines },
              await loadReviewedSources(input, activeSignal),
              gateActive ? gateTreatments : undefined,
            ),
            activeSignal,
            { provider: context, enabled: opts.config.review.caller_evidence },
          ));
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
    const onSecondSampleUsed = (rowId: string | null) => {
      if (rowId) usedSecondSampleRows.add(rowId);
      decision?.markUsed(rowId);
    };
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
      ...(opts.config.review.gate !== "on" ? { onSecondSampleUsed } : {}),
      ...(customAgents ? { customAgents } : {}),
    });
    appendDocsContract(scheduledChunks, routingPlan, docsContract, contractReviewer);
    if (docsContract?.claims.length) {
      try {
        throwIfAborted(activeSignal);
        const recorded = buildRecordedRunInput(scheduledChunks.map((chunk) => ({ ...chunk, repo: repoKey })));
        state?.assertRunInputRecordable(runId, recorded);
      } catch (error) {
        if (isAbort(error, activeSignal)) throw error;
        throw new Error("docsContract chunk inventory preflight failed", { cause: error });
      }
    }
    // Conservative uncached bound: same effective tool/turn limits as review execution.
    const contractChunk = docsContract?.claims.length ? scheduledChunks.at(-1) : undefined;
    const contractToolReads = contractChunk
      ? effectiveToolReadBudget(
          input,
          {
            chunk: contractChunk,
            reviewer: "correctness",
            ...(opts.config.review.caller_evidence
              ? { evidenceReadBudget: opts.config.review.evidence_read_budget }
              : {}),
          },
          profile,
        )
      : 0;
    const contractSurcharge = docsContractSurcharge(
      docsContract,
      contractReviewer?.model ?? "",
      profile.max_turns?.correctness ?? contractToolReads + 5,
      runner,
      opts.config.prices,
    );
    const contractPriceUnknown = contractSurcharge === null && opts.config.review.max_cost_usd !== undefined;
    const contractOverBudget =
      contractSurcharge !== null &&
      opts.config.review.max_cost_usd !== undefined &&
      contractSurcharge > opts.config.review.max_cost_usd;
    const contractEstimate = (estimate: number | null) =>
      addDocsContractEstimate(estimate, contractSurcharge);
    if (docsContract)
      human?.(
        `Documentation-contract selection: ${docsContract.status}; ${docsContract.claims.length} owned claims; conservative uncached evidence-byte cost estimate ${contractSurcharge === null ? "unknown" : contractSurcharge.toFixed(6)}`,
      );
    let plan = planReviewRuns(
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
    plan = { ...plan, reviewRuns: plan.reviewRuns + gate.planned };
    plannedChunks = plan.chunks;
    state?.updateRunPlan(runId, {
      planned: plan.reviewRuns,
      profile: profile.name,
      chunks: plan.chunks,
      samples: Object.values(plan.samples).reduce((sum, samples) => sum + samples, 0),
      models,
    });
    const preGatePlanned =
      opts.noCache || opts.fresh ? plan.reviewRuns : gatePlan.planned + (docsContract?.claims.length ? 1 : 0);
    const preGateGateEstimate =
      gatePlan.planned === 0
        ? 0
        : (estimatedMeteredReviewCost(state, runner, {
            repo: repoKey,
            prices: opts.config.prices,
            reviewers: [
              {
                reviewer: "gate",
                model: (models.gate ?? models.classifier) as string,
                instances: gatePlan.planned,
              },
            ],
          }) ?? 0);
    const preGateGuard =
      opts.config.review.gate === "on" || contractPriceUnknown || contractOverBudget
        ? selectCostGuard({
            force: opts.force ?? false,
            planned: preGatePlanned,
            maxPlannedRuns: opts.config.review.max_planned_runs,
            estimatedCost: contractEstimate(preGateGateEstimate),
            ...(contractPriceUnknown ? { measuredCostComplete: false } : {}),
            ...(opts.config.review.max_cost_usd === undefined
              ? {}
              : { maxCost: opts.config.review.max_cost_usd }),
          })
        : null;
    if (preGateGuard) {
      const taskCounts = { planned: preGatePlanned, completed: 0, successful: 0, failed: 0 };
      human?.(preGateGuard.text);
      cacheAccounting = {
        cache: {
          status: "off",
          reason: "pending gate guard",
          reused: 0,
          total: new Set(routingPlan.runnable.map((task) => task.chunk_id)).size,
        },
        tasks_reused: 0,
        tasks_total: routingPlan.runnable.length,
      };
      plannedRuns = preGatePlanned;
      state?.updateRunPlan(runId, {
        planned: preGatePlanned,
        profile: profile.name,
        chunks: plan.chunks,
        samples: routingPlan.runnableRuns,
        models,
      });
      state?.finishRun(runId, {
        status: "refused",
        ...noModelAccounting,
        ...taskCounts,
        planned: preGatePlanned,
        profile: profile.name,
        models,
        skipped: { refusal: { reason: preGateGuard.reason } } as ReviewerSkippedStats,
      });
      sink.emit({
        type: "run.started",
        mode: opts.mode,
        repo: repoKey,
        profile: profile.name,
        reason: profile.reason,
        plan: outputPlan(plan),
        base_sha: input.base_sha,
        head_sha: input.head_sha,
        rerun: { chunks: [{ unavailable: "not-recorded" }] },
        ts: opts.now?.() ?? new Date().toISOString(),
        run_id: runId,
      });
      runStarted = true;
      for (const event of pendingGateEvents.splice(0)) sink.emit(event);
      const approval = decideApproval({ mode: opts.config.github.approve, status: "refused", findings: [] });
      const outputStats = {
        tokens_est: 0,
        ...noModelAccounting,
        task_counts: taskCounts,
        chunks_reused: 0,
        ...cacheAccounting,
        findings_n: 0,
        static_checks: staticChecks,
        refusal: {
          planned: preGatePlanned,
          max: opts.config.review.max_planned_runs,
          reason: preGateGuard.reason,
        },
        models,
        ...(approval ? { approval } : {}),
      };
      const final = finalOutput(
        runId,
        opts.mode,
        repoKey,
        input,
        profile,
        plan,
        [],
        {},
        outputStats,
        2,
        initialDocumentation,
      );
      if (outputFormat === "json") out?.(serializeFinalJson(final));
      terminalEmitted = true;
      sink.emit({ type: "run.completed", stats: toOutputStats(final.stats), exit_code: 2 });
      return {
        exitCode: 2,
        reportPath: "",
        findings: 0,
        plannedRuns: preGatePlanned,
        maxPlannedRuns: opts.config.review.max_planned_runs,
        text: preGateGuard.text,
      };
    }
    let rerun: OutputRerun = { chunks: [{ unavailable: "not-recorded" }] };
    emitStarted = () => {
      if (runStarted) return;
      let started: OutputEvent = {
        type: "run.started",
        mode: opts.mode,
        repo: repoKey,
        profile: profile.name,
        reason: profile.reason,
        plan: outputPlan(plan),
        base_sha: input.base_sha,
        head_sha: input.head_sha,
        rerun,
        ts: opts.now?.() ?? new Date().toISOString(),
        run_id: runId,
      };
      if (outputEventSize(started) > MAX_OUTPUT_EVENT_BYTES) {
        rerun = { chunks: [{ unavailable: "too-large" }] };
        started = { ...started, rerun };
      }
      sink.emit(started);
      runStarted = true;
      for (const event of pendingGateEvents.splice(0)) sink.emit(event);
    };
    planned = true;
    // Observed accounting is independent of historical estimates and legacy --force.
    const refuseObservedCost = (
      accounting: ReturnType<typeof aggregateRunCosts>,
      checkpoint: NonNullable<Parameters<StateDb["finishRun"]>[1]>,
      chargeable: number,
      logical: number,
      attempts: number,
      steps: number,
      postReview = false,
    ): LocalReviewResult | undefined => {
      throwIfAborted(activeSignal);
      // Preserve the established post-review missing-price skip, not missing telemetry.
      const skipMissingPrice =
        postReview && accounting.unpriced_models.length > 0 && !accounting.cost_components?.subscription;
      const decision = selectCostGuard({
        force: opts.force ?? false,
        planned: 0, // Existing full-plan guards still own size admission.
        maxPlannedRuns: opts.config.review.max_planned_runs,
        measuredCost: skipMissingPrice ? 0 : realSpendCost(accounting).cost_usd,
        ...(skipMissingPrice ? {} : { measuredCostComplete: realSpendCost(accounting).cost_complete }),
        estimatedCost: null,
        ...(opts.config.review.max_cost_usd === undefined
          ? {}
          : { maxCost: opts.config.review.max_cost_usd }),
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
        chunks_reused: cacheAccounting.cache.reused,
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
      state?.updateRunPlan(runId, {
        planned: logical,
        profile: profile.name,
        chunks: plan.chunks,
        samples: cacheAccounting.tasks_total,
        models,
      });
      state?.finishRun(runId, {
        ...stats,
        status: "refused",
        profile: profile.name,
        chunks: plan.chunks,
        skipped: { ...checkpoint.skipped, refusal: { reason: decision.reason } } as ReviewerSkippedStats,
      });
      const approval = decideApproval({ mode: opts.config.github.approve, status: "refused", findings: [] });
      const outputStats = toOutputStats({ ...stats, ...(approval ? { approval } : {}) });
      emitStarted?.();
      if (outputFormat === "json")
        out?.(
          serializeFinalJson(
            finalOutput(
              runId,
              opts.mode,
              repoKey,
              input,
              profile,
              plan,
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
        reportPath: "",
        findings: 0,
        plannedRuns: chargeable,
        maxPlannedRuns: opts.config.review.max_planned_runs,
        text: decision.text,
      };
    };
    if (opts.config.review.gate === "on") {
      modelExecutionStarted = true;
      gate = await executeGate(gatePlan, {
        repo: repoKey,
        cwd: input.cwd,
        model: (models.gate ?? models.classifier) as string,
        runner,
        store: state ?? { lookupGateVerdict: () => null, upsertGateVerdict: () => undefined },
        onBatchComplete: onGateBatchComplete,
        ...(activeSignal ? { signal: activeSignal } : {}),
        ...(decision ? { decision } : {}),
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
      gateAccounting = aggregateRunCosts(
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
        ...gate.task_counts,
        planned: plan.reviewRuns,
        ...gateAccounting,
        tokens_est: gate.tokens_est,
        ...(gateAccounting.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: gateAccounting.tokens_cache_read }),
        models,
      };
      failureAttempts = gateAttempts();
      failureSteps = gateSteps();
      persistGate();
      const gateRefusal = refuseObservedCost(
        gateAccounting,
        failureStats ?? {},
        plan.reviewRuns,
        routingPlan.logicalRuns + gate.task_counts.planned,
        gateAttempts(),
        gateSteps(),
      );
      if (gateRefusal) return gateRefusal;
      gateTreatments = selectGateTreatments(gate.verdicts, true);
      gateActive = gateTreatments.size > 0;
      if (gateActive) {
        scheduledChunks =
          opts.exactChunks ??
          (opts.mode === "scan"
            ? scanReviewChunks(
                input as ScanInput,
                { maxFiles: profile.chunk_max_files, maxDiffLines: profile.chunk_max_lines },
                gateTreatments,
              )
            : await enrichCallerContext(
                input,
                chunkReviewInput(
                  input,
                  rules,
                  { maxFiles: profile.chunk_max_files, maxDiffLines: profile.chunk_max_lines },
                  await loadReviewedSources(input, activeSignal),
                  gateTreatments,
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
      if (docsContract)
        scheduledChunks = scheduledChunks.filter((chunk) => !chunk.chunk.id.startsWith("docs-contract-v1:"));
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
        onSecondSampleUsed,
        ...(customAgents ? { customAgents } : {}),
      });
      appendDocsContract(scheduledChunks, routingPlan, docsContract, contractReviewer);
      plan = planReviewRuns(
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
      plan = { ...plan, reviewRuns: plan.reviewRuns + gate.planned };
      if (failureStats) failureStats.planned = plan.reviewRuns;
      plannedRuns = plan.reviewRuns;
      plannedChunks = plan.chunks;
      state?.updateRunPlan(runId, {
        planned: plan.reviewRuns,
        profile: profile.name,
        chunks: plan.chunks,
        samples: routingPlan.runnableRuns,
        models,
      });
    }
    const rerunRefs = new Map<string, ReturnType<typeof chunkRerunManifestV3>>();
    try {
      throwIfAborted(activeSignal);
      const captured =
        input.mode === "staged" ? await captureRecordedSnapshot(input, activeSignal) : undefined;
      if (captured?.status === "unavailable") throw new Error(captured.reason);
      const recorded = buildRecordedRunInput(
        scheduledChunks.map((chunk) => ({
          ...chunk,
          repo: repoKey,
          ...(captured ? { source_snapshot: captured.snapshot } : {}),
        })),
      );
      state?.putRunInput(runId, recorded);
      const input_ref = recordedRunInputRef(recorded);
      rerun = {
        chunks: scheduledChunks.map(({ chunk }) => ({
          version: 3 as const,
          input_ref,
          chunk_id: chunk.id,
          digest: rerunManifestV3Digest(input_ref, chunk.id),
        })),
      };
      for (const ref of rerun.chunks) if ("chunk_id" in ref) rerunRefs.set(ref.chunk_id, ref);
    } catch (error) {
      if (isAbort(error, activeSignal)) throw error;
      if (docsContract?.claims.length)
        throw new Error("docsContract chunk inventory could not be recorded", { cause: error });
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
    plannedRuns = plan.reviewRuns;
    emitStarted();
    sink.emit({ type: "documentation.updated", documentation: initialDocumentation });
    throwIfAborted(activeSignal);
    stage(progress, opts, "static", "start");
    const staticResults = await runStaticStage(repoConfig?.static ?? [], input, opts.staticRunner, {
      checks: opts.config.checks,
      builtinInput: originalForGuards,
      ...(opts.staticOptions?.osvTransport ? { osvTransport: opts.staticOptions.osvTransport } : {}),
      ...(activeSignal ? { signal: activeSignal } : {}),
    });
    staticChecks = projectStaticChecks(staticResults);
    builtinStaticFailed = hasFailedBuiltin(staticResults);
    throwIfAborted(activeSignal);
    stage(progress, opts, "static", "end");
    sink?.emit({ type: "stage.completed", stage: "static" });
    const diagnostics = [
      ...new Set([
        ...runtime.diagnostics,
        ...routeDiagnostics,
        ...selection.diagnostics,
        ...trivial.diagnostics,
        ...resolvedRules.diagnostics,
        ...gate.diagnostics,
        ...(docsContract
          ? [
              `Documentation-contract ${docsContract.status}: ${docsContract.claims.length} owned claims; omissions ${JSON.stringify(docsContract.omissions)}; conservative uncached estimate`,
            ]
          : []),
      ]),
    ];
    const staticFindings = staticResults.flatMap((result) => result.findings);
    if (!opts.force && trivial.reason) {
      plan = { ...plan, reviewRuns: 0 };
      const approvalFindings = staticResults.flatMap((result) => result.findings);
      const filtered = await filterFindings({
        repoKey,
        cwd: input.cwd,
        findings: approvalFindings,
        ...(opts.mode !== "scan" && state ? { rejected: state.rejectedFingerprints(repoKey) } : {}),
        posted: new Set(),
        maxInline: Number.MAX_SAFE_INTEGER,
        inlineMinSeverity: opts.config.review.inline_min_severity,
        nitpicks,
        riskReport: risk.report,
        learnings,
      });
      const approval = decideApproval({
        mode: opts.config.github.approve,
        status: builtinStaticFailed ? "partial" : "completed",
        findings: approvalFindings,
      });
      const report = await writeMarkdownReport(
        reportRepo,
        input,
        filtered.findings,
        [`Skipped review: ${trivial.reason}`, selectionText(selection.excluded, diagnostics)]
          .filter(Boolean)
          .join("\n\n"),
        {
          enabled: opts.config.output.footer,
          url: opts.config.output.footer_url,
          label: opts.config.output.footer_label,
          runId,
        },
        filtered.nitpicks,
        undefined,
        undefined,
        initialDocumentation,
        staticChecks,
        undefined,
        approval,
      );
      const text = [
        `Skipped review: ${trivial.reason}`,
        selectionText(selection.excluded, diagnostics),
        renderTerminal(filtered.findings, report.path, filtered.nitpicks, new Map(), false, approval),
      ]
        .filter(Boolean)
        .join("\n\n");
      const exitCode = builtinStaticFailed ? 2 : failOn && hasAtOrAbove(filtered.findings, failOn) ? 1 : 0;
      const stats = {
        ...(gateAccounting ?? noModelAccounting),
        ...gate.task_counts,
        tokens_est: gate.tokens_est,
        chunks_reused: 0,
        cache: { status: "off" as const, reason: "no runnable reviewer tasks", reused: 0, total: 0 },
        tasks_reused: 0,
        tasks_total: 0,
        findings_n: filtered.findings.length,
        static_checks: staticChecks,
        attempts: gateAttempts(),
        steps: gateSteps(),
        models,
        skipped_reason: trivial.reason,
        excluded: selection.excluded,
        selection_diagnostics: diagnostics,
      };
      const outputStats = { ...stats, ...(approval ? { approval } : {}) };
      state?.finishRun(runId, {
        ...stats,
        status: builtinStaticFailed ? "partial" : "completed",
        profile: emptyProfile.name,
      });
      const final = finalOutput(
        runId,
        opts.mode,
        repoKey,
        input,
        emptyProfile,
        plan,
        filtered.findings,
        {},
        outputStats,
        exitCode,
        initialDocumentation,
        builtinStaticFailed ? "partial" : undefined,
      );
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
        exit_code: exitCode,
        ...(builtinStaticFailed ? { status: "partial" as const } : {}),
      });
      return {
        exitCode,
        reportPath: report.path,
        findings: filtered.findings.length,
        text,
        jsonOutput: final,
        ...(builtinStaticFailed ? { runStatus: "partial" as const } : {}),
      };
    }
    stage(progress, opts, "recall", "start");
    const recallClient =
      opts.recallClient !== undefined
        ? opts.recallClient
        : recallClientFor(opts.config, repoKey, opts.devBankId);
    const recall = await runRecallStage(input, rules, recallClient, repoKey, buildTuiHitFilter(state));
    throwIfAborted(activeSignal);
    stage(progress, opts, "recall", "end");
    for (const name of ["risk", "recall"] as const) sink.emit({ type: "stage.completed", stage: name });
    logRecall(recall, human);
    human?.(selectionText(selection.excluded, diagnostics));
    human?.(
      planText(
        profile.name,
        profile.reason,
        { ...plan, runnable: routingPlan.runnable },
        planCapText(input, scheduledChunks, profile, selection.classifications),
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
    const guardRunnableTasks = routingPlan.runnable;
    const guardCachePlan =
      opts.config.review.gate === "on"
        ? undefined
        : state
          ? await prepareLocalCache({
              input,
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
              routingPlan,
              signatureFor,
              ...(activeSignal ? { signal: activeSignal } : {}),
            })
          : undefined;
    const guardReusedTaskIds = new Set(guardCachePlan?.reusedTasks.map((task) => task.task_index));
    const guardFreshReviewRuns = guardRunnableTasks.filter(
      (task) => !guardReusedTaskIds.has(task.task_index),
    ).length;
    const guardPostReviewFloor = postReviewRunCount({
      verify: profile.verify,
      freshReviewRuns: guardFreshReviewRuns,
      findings: 1,
      walkthrough: opts.config.review.walkthrough,
    });
    const guardPlannedChargeable = gate.planned + guardFreshReviewRuns + guardPostReviewFloor;
    cacheAccounting = guardCachePlan
      ? {
          ...guardCachePlan.accounting,
          cache: { ...guardCachePlan.accounting.cache, reused: 0 },
          tasks_reused: 0,
        }
      : {
          cache: {
            status: "off",
            reason: "gate cache deferred",
            reused: 0,
            total: new Set(guardRunnableTasks.map((task) => task.chunk_id)).size,
          },
          tasks_reused: 0,
          tasks_total: guardRunnableTasks.length,
        };
    const paidReviewers = new Map<string, { reviewer: Reviewer; model: string; instances: number }>();
    for (const task of guardRunnableTasks) {
      if (guardCachePlan?.active && guardReusedTaskIds.has(task.task_index)) continue;
      const key = `${task.reviewer}\0${task.model}`;
      const paid = paidReviewers.get(key);
      if (paid) paid.instances += 1;
      else paidReviewers.set(key, { reviewer: task.reviewer, model: task.model, instances: 1 });
    }
    const maxCost = opts.config.review.max_cost_usd;
    const reviewEstimate =
      maxCost === undefined
        ? null
        : paidReviewers.size === 0
          ? 0
          : (estimatedMeteredReviewCost(state, runner, {
              repo: repoKey,
              prices: opts.config.prices,
              reviewers: [...paidReviewers.values()],
            }) ?? null);
    const verifierEstimate =
      guardPostReviewFloor === 0
        ? 0
        : (estimatedMeteredReviewCost(state, runner, {
            repo: repoKey,
            prices: opts.config.prices,
            reviewers: [
              { reviewer: "verifier", model: models.verifier as string, instances: guardPostReviewFloor },
            ],
          }) ?? 0);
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
    const estimatedCost =
      reviewEstimate === null
        ? contractSurcharge
        : contractEstimate(reviewEstimate + verifierEstimate + gateEstimate);
    state?.updateRunPlan(runId, {
      planned: guardPlannedChargeable,
      profile: profile.name,
      chunks: plan.chunks,
      samples: routingPlan.runnableRuns,
      models,
    });
    const guard =
      opts.config.review.gate === "on"
        ? null
        : selectCostGuard({
            force: opts.force ?? false,
            planned: guardPlannedChargeable,
            maxPlannedRuns: opts.config.review.max_planned_runs,
            estimatedCost,
            ...(maxCost === undefined ? {} : { maxCost }),
          });
    if (guard) {
      const taskCounts = { planned: guardPlannedChargeable, completed: 0, successful: 0, failed: 0 };
      const refusal = guard.text;
      human?.(refusal);
      const cacheLine = renderCacheDiagnostic(
        cacheAccounting.cache,
        cacheAccounting.tasks_reused,
        cacheAccounting.tasks_total,
      );
      if (cacheLine) human?.(cacheLine);
      state?.finishRun(runId, {
        status: "refused",
        ...noModelAccounting,
        ...taskCounts,
        profile: profile.name,
        models,
        skipped: { refusal: { reason: guard.reason } } as ReviewerSkippedStats,
      });
      const approval = decideApproval({ mode: opts.config.github.approve, status: "refused", findings: [] });
      const stats = {
        tokens_est: 0,
        ...noModelAccounting,
        task_counts: taskCounts,
        chunks_reused: cacheAccounting.cache.reused,
        ...cacheAccounting,
        findings_n: 0,
        static_checks: staticChecks,
        refusal: {
          planned: guardPlannedChargeable,
          max: opts.config.review.max_planned_runs,
          reason: guard.reason,
        },
        models,
      };
      const outputStats = { ...stats, ...(approval ? { approval } : {}) };
      const final = finalOutput(
        runId,
        opts.mode,
        repoKey,
        input,
        profile,
        plan,
        [],
        {},
        outputStats,
        2,
        initialDocumentation,
      );
      if (outputFormat === "json") out?.(serializeFinalJson(final));
      terminalEmitted = true;
      sink?.emit({ type: "run.completed", stats: toOutputStats(final.stats), exit_code: 2 });
      return {
        exitCode: 2,
        reportPath: "",
        findings: 0,
        plannedRuns: guardPlannedChargeable,
        maxPlannedRuns: opts.config.review.max_planned_runs,
        text: refusal,
      };
    }
    if (opts.config.review.gate === "shadow") {
      modelExecutionStarted = true;
      gate = await executeGate(gatePlan, {
        repo: repoKey,
        cwd: input.cwd,
        model: (models.gate ?? models.classifier) as string,
        runner,
        store: state ?? { lookupGateVerdict: () => null, upsertGateVerdict: () => undefined },
        onBatchComplete: onGateBatchComplete,
        ...(activeSignal ? { signal: activeSignal } : {}),
        ...(decision ? { decision } : {}),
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
      gateAccounting = aggregateRunCosts(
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
        ...gate.task_counts,
        planned: plan.reviewRuns,
        ...gateAccounting,
        tokens_est: gate.tokens_est,
        ...(gateAccounting.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: gateAccounting.tokens_cache_read }),
        models,
      };
      failureAttempts = gateAttempts();
      failureSteps = gateSteps();
      persistGate();
      const gateRefusal = refuseObservedCost(
        gateAccounting,
        failureStats ?? {},
        plan.reviewRuns,
        routingPlan.logicalRuns + gate.task_counts.planned,
        gateAttempts(),
        gateSteps(),
      );
      if (gateRefusal) return gateRefusal;
      diagnostics.push(...gate.diagnostics);
      if (docsContract)
        scheduledChunks = scheduledChunks.filter((chunk) => !chunk.chunk.id.startsWith("docs-contract-v1:"));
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
        onSecondSampleUsed,
        ...(customAgents ? { customAgents } : {}),
      });
      appendDocsContract(scheduledChunks, routingPlan, docsContract, contractReviewer);
    }
    const reusableTasks = routingPlan.runnable;
    const cachePlan = state
      ? await prepareLocalCache({
          input,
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
          routingPlan,
          signatureFor,
          ...(activeSignal ? { signal: activeSignal } : {}),
        })
      : {
          active: false,
          groups: [],
          hits: [],
          reusedTasks: [],
          accounting: {
            cache: {
              status: "off" as const,
              reason: opts.mode === "scan" ? "scan mode" : "state unavailable",
              reused: 0,
              total: new Set(reusableTasks.map((task) => task.chunk_id)).size,
            },
            tasks_reused: 0,
            tasks_total: reusableTasks.length,
          },
        };
    const plannedCacheAccounting = cachePlan.accounting;
    const reusedTaskIds = new Set(cachePlan.reusedTasks.map((task) => task.task_index));
    const freshReviewRuns = reusableTasks.filter((task) => !reusedTaskIds.has(task.task_index)).length;
    const finalPostReviewFloor = postReviewRunCount({
      verify: profile.verify,
      freshReviewRuns,
      findings: 1,
      walkthrough: opts.config.review.walkthrough,
    });
    const finalPlannedChargeable = gate.planned + freshReviewRuns + finalPostReviewFloor;
    const finalPlannedLogical = finalPlannedChargeable + reusedTaskIds.size + routingPlan.skipped.length;
    state?.updateRunPlan(runId, {
      planned:
        finalPlannedLogical +
        optionalEquivalenceReservation(
          profile.verify,
          finalPlannedChargeable,
          opts.config.review.max_planned_runs,
        ),
      profile: profile.name,
      chunks: plan.chunks,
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
          : (estimatedMeteredReviewCost(state, runner, {
              repo: repoKey,
              prices: opts.config.prices,
              reviewers: [...finalPaidReviewers.values()],
            }) ?? null);
    const finalVerifierEstimate =
      finalPostReviewFloor === 0
        ? 0
        : (estimatedMeteredReviewCost(state, runner, {
            repo: repoKey,
            prices: opts.config.prices,
            reviewers: [
              { reviewer: "verifier", model: models.verifier as string, instances: finalPostReviewFloor },
            ],
          }) ?? 0);
    const finalGuard =
      opts.config.review.gate === "on" || opts.config.review.gate === "shadow"
        ? selectCostGuard({
            force: opts.force ?? false,
            // Shadow already passed size admission; only recheck cost before review.
            planned: opts.config.review.gate === "on" ? finalPlannedChargeable : 0,
            maxPlannedRuns: opts.config.review.max_planned_runs,
            estimatedCost:
              finalReviewEstimate === null
                ? contractSurcharge === null
                  ? null
                  : contractSurcharge + (gateAccounting ? realSpendCost(gateAccounting).cost_usd : 0)
                : contractEstimate(
                    finalReviewEstimate +
                      finalVerifierEstimate +
                      (gateAccounting ? realSpendCost(gateAccounting).cost_usd : 0),
                  ),
            measuredCost: gateAccounting ? realSpendCost(gateAccounting).cost_usd : 0,
            measuredCostComplete: gateAccounting ? realSpendCost(gateAccounting).cost_complete : true,
            ...(maxCost === undefined ? {} : { maxCost }),
          })
        : undefined;
    if (finalGuard) {
      const refusal = finalGuard.text;
      human?.(refusal);
      const refusalTaskCounts = mergeGateTaskCounts(
        {
          planned: finalPlannedLogical - gate.task_counts.planned,
          completed: 0,
          successful: 0,
          failed: 0,
        },
        gate,
      );
      state?.finishRun(runId, {
        status: "refused",
        ...gateAccounting,
        tokens_est: gate.tokens_est,
        ...(gateAccounting?.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: gateAccounting?.tokens_cache_read ?? 0 }),
        profile: profile.name,
        models,
        skipped: { refusal: { reason: finalGuard.reason } } as ReviewerSkippedStats,
        ...refusalTaskCounts,
      });
      const approval = decideApproval({ mode: opts.config.github.approve, status: "refused", findings: [] });
      const stats = {
        ...gateAccounting,
        tokens_est: gate.tokens_est,
        ...(gateAccounting?.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: gateAccounting?.tokens_cache_read ?? 0 }),
        chunks_reused: cacheAccounting.cache.reused,
        ...cacheAccounting,
        findings_n: 0,
        attempts: gateAttempts(),
        steps: gateSteps(),
        ...refusalTaskCounts,
        task_counts: refusalTaskCounts,
        static_checks: staticChecks,
        refusal: {
          planned: finalPlannedChargeable,
          max: opts.config.review.max_planned_runs,
          reason: finalGuard.reason,
        },
        models,
      };
      const outputStats = { ...stats, ...(approval ? { approval } : {}) };
      const final = finalOutput(
        runId,
        opts.mode,
        repoKey,
        input,
        profile,
        plan,
        [],
        {},
        outputStats,
        2,
        initialDocumentation,
      );
      if (outputFormat === "json") out?.(serializeFinalJson(final));
      terminalEmitted = true;
      sink?.emit({ type: "run.completed", stats: toOutputStats(final.stats), exit_code: 2 });
      return {
        exitCode: 2,
        reportPath: "",
        findings: 0,
        plannedRuns: finalPlannedChargeable,
        maxPlannedRuns: opts.config.review.max_planned_runs,
        text: refusal,
      };
    }
    const logicalTasks = reusableTasks.length;
    const reusedCount = cachePlan.reusedTasks.length;
    const zeroUsage = { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 };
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
    const signal = activeSignal;
    throwIfAborted(signal);
    let review: Awaited<ReturnType<typeof runConfiguredReviews>>;
    const recordReviewFailureStats = (partial: Awaited<ReturnType<typeof runConfiguredReviews>>) => {
      const instances = partial.instances ?? [];
      const capCounts = {
        timed_out: instances.filter((instance) => instance.timed_out === true).length,
        finalized_after_cap: instances.filter((instance) => instance.finalized_after_cap === true).length,
      };
      const prefix = prefixCacheMeasurement(instances);
      prefixCache = prefix;
      const accounting = aggregateRunCosts(instances, models, opts.config.prices, [
        ...(gate.task_counts.completed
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
          : []),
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
      failureAttempts = partial.attempts + (documentation?.attempt_costs?.length ?? 0) + gateAttempts();
      failureSteps = partial.steps + gateSteps();
      failureStats = {
        tokens_est: partial.tokens_est + (documentation?.tokens_est ?? 0) + gate.tokens_est,
        ...(accounting.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: accounting.tokens_cache_read }),
        ...mergeGateTaskCounts(
          {
            planned: (partial.task_counts?.planned ?? 0) + documentationTasks.planned,
            completed: (partial.task_counts?.completed ?? 0) + documentationTasks.completed,
            successful: (partial.task_counts?.successful ?? 0) + documentationTasks.successful,
            failed: (partial.task_counts?.failed ?? 0) + documentationTasks.failed,
          },
          gate,
        ),
        ...capCounts,
        ...accounting,
        cost_usd: accounting.unpriced_models.length ? null : accounting.cost_usd,
        cost_complete: accounting.cost_complete,
        findings_n: partial.findings.length,
        profile: profile.name,
        chunks: plannedChunks,
        chunks_reused: cacheAccounting.cache.reused,
        ...cacheAccounting,
        samples: instances.length,
        ...(instances.length ? { instances } : {}),
        ...(prefix.measured
          ? { prefix_cache_hits: prefix.hits, prefix_cache_measured: prefix.measured }
          : {}),
        ...(partial.skipped ? { skipped: partial.skipped } : {}),
        models,
      };
      return prefix;
    };
    try {
      let debugArtifacts: ReturnType<typeof createDebugArtifactSink> | undefined;
      if (opts.debugArtifacts) {
        try {
          debugArtifacts = createDebugArtifactSink({
            statePath: defaultStatePath(),
            runId,
            reviewRoot: input.cwd,
            warn: cleanupWarning,
          });
          cleanupWarning(
            `Private debug artifacts (sensitive; capture may be unavailable): ${debugArtifacts.path}`,
          );
        } catch {
          cleanupWarning(DEBUG_ARTIFACT_WARNING);
        }
      }
      modelExecutionStarted = true;
      review = await runConfiguredReviews(input, rules, runner, activeReviewers, packContext, {
        profile,
        documentationByChunk,
        ...(docsContract
          ? {
              docsContract,
              onDocsContractDropped: (count: number) => {
                const diagnostic = `Documentation-contract ownership: dropped ${count} nonowned reviewer findings`;
                diagnostics.push(diagnostic);
                human?.(diagnostic);
              },
            }
          : {}),
        repoKey,
        runId,
        signal,
        captureAttribution: cachePlan.active || profile.verify || !!docsContract,
        allowMissingFindingIds: opts.mode === "scan",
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
        onReviewerOutput: (output) => state?.putReviewerOutput(runId, output.task_id, output),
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
    sink?.emit({ type: "stage.completed", stage: "review", counts: { findings: review.findings.length } });
    for (const failure of review.failures ?? [])
      human?.(`Reviewer ${failure.source} failed: ${failure.message}`);
    logSkipped(review.skipped, human);
    const documentationContributorsForRun = documentationContributors(review);
    const inventoryRuns =
      opts.mode !== "scan" && profile.verify && freshReviewRuns > 0
        ? documentationInventoryTaskCount(documentationContributorsForRun)
        : 0;
    const postReviewRuns = postReviewRunCount({
      verify: profile.verify,
      freshReviewRuns,
      findings: review.findings.length,
      contributors: documentationContributorsForRun,
      walkthrough: opts.config.review.walkthrough,
    });
    const postReviewChargeable = gate.task_counts.planned + freshReviewRuns + postReviewRuns;
    // Review owns the complete logical roster, including skips and reused identities once each.
    // Cache totals and freshReviewRuns count runnable/chargeable work, not that roster.
    const postReviewLogical =
      (review.task_counts?.planned ?? routingPlan.logicalRuns) + postReviewRuns + gate.task_counts.planned;
    const cumulativeReviewAccounting = (verification?: Awaited<ReturnType<typeof runVerifyStage>>) =>
      aggregateRunCosts(review.instances ?? [], models, opts.config.prices, [
        ...(gate.planned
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
          : []),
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
      review.attempts + gate.task_counts.completed,
      review.steps + gateSteps(),
      true,
    );
    if (reviewCostRefusal) return reviewCostRefusal;
    const estimatedAdditional =
      opts.config.review.max_cost_usd === undefined
        ? null
        : postReviewRuns === 0
          ? 0
          : (estimatedMeteredReviewCost(state, runner, {
              repo: repoKey,
              prices: opts.config.prices,
              reviewers: [
                {
                  reviewer: "verifier",
                  model: models.verifier as string,
                  instances: postReviewRuns,
                },
              ],
            }) ?? null);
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
    state?.updateRunPlan(runId, {
      planned:
        postReviewLogical +
        optionalEquivalenceReservation(
          profile.verify,
          postReviewChargeable,
          opts.config.review.max_planned_runs,
        ),
      profile: profile.name,
      chunks: plan.chunks,
      samples: cacheAccounting.tasks_total,
      models,
    });
    if (postReviewGuard) {
      human?.(postReviewGuard.text);
      const reviewTaskCounts = review.task_counts ?? {
        planned: freshReviewRuns,
        completed: freshReviewRuns,
        successful: freshReviewRuns - (review.failures?.length ?? 0),
        failed: review.failures?.length ?? 0,
      };
      const refusalTaskCounts = mergeGateTaskCounts(
        {
          planned: postReviewLogical - gate.task_counts.planned,
          completed: reviewTaskCounts.completed,
          successful: reviewTaskCounts.successful,
          failed: reviewTaskCounts.failed,
        },
        gate,
      );
      const refusalStats = {
        tokens_est: review.tokens_est + gate.tokens_est,
        chunks_reused: cacheAccounting.cache.reused,
        ...reviewAccounting,
        ...(reviewAccounting.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: reviewAccounting.tokens_cache_read }),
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
        unpriced_models: reviewAccounting.unpriced_models,
        ...cacheAccounting,
        instances: review.instances ?? [],
        cost_usd: reviewAccounting.unpriced_models.length ? null : reviewAccounting.cost_usd,
        findings_n: 0,
        planned: refusalTaskCounts.planned,
        completed: refusalTaskCounts.completed,
        successful: refusalTaskCounts.successful,
        failed: refusalTaskCounts.failed,
        task_counts: refusalTaskCounts,
        attempts: review.attempts + gateAttempts(),
        steps: review.steps + gateSteps(),
        refusal: {
          planned: postReviewChargeable,
          max: opts.config.review.max_planned_runs,
          reason: postReviewGuard.reason,
        },
        models,
      };
      const approval = decideApproval({ mode: opts.config.github.approve, status: "refused", findings: [] });
      const outputStats = { ...refusalStats, ...(approval ? { approval } : {}) };
      state?.finishRun(runId, {
        status: "refused",
        ...refusalStats,
        profile: profile.name,
        chunks: plan.chunks,
        skipped: { refusal: { reason: postReviewGuard.reason } } as ReviewerSkippedStats,
      });
      terminalEmitted = true;
      if (outputFormat === "json")
        out?.(
          serializeFinalJson(
            finalOutput(
              runId,
              opts.mode,
              repoKey,
              input,
              profile,
              plan,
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
        reportPath: "",
        findings: 0,
        plannedRuns: postReviewChargeable,
        maxPlannedRuns: opts.config.review.max_planned_runs,
        text: postReviewGuard.text,
      };
    }
    if (inventoryRuns > 0) {
      documentation = await runDocumentationInventory({
        contributors: documentationContributorsForRun,
        cwd: input.cwd,
        approvedPackages: new Set(opts.config.documentation.packages),
        provider: new Context7DocumentationProvider({
          enabled: opts.config.documentation.enabled,
          ...(process.env.CONTEXT7_API_KEY ? { apiKey: process.env.CONTEXT7_API_KEY } : {}),
          ...(signal ? { signal } : {}),
        }),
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
    const inventoryCostRefusal = refuseObservedCost(
      cumulativeReviewAccounting(),
      failureStats ?? {},
      postReviewChargeable,
      postReviewLogical,
      review.attempts + (documentation?.attempt_costs?.length ?? 0) + gate.task_counts.completed,
      review.steps + gateSteps(),
      true,
    );
    if (inventoryCostRefusal) return inventoryCostRefusal;
    if (signal?.aborted) {
      recordReviewFailureStats(review);
      throwIfAborted(signal);
    }
    if (opts.mode === "scan") review = normalizeScanFindingIds(input, review);
    let verified: Awaited<ReturnType<typeof runVerifyStage>>;
    const contractFindingIds = new Set(
      docsContract
        ? review.findings
            .filter((finding) =>
              review.attribution?.contributors[finding.id]?.some(
                (item) => item.identity.docs_contract === docsContract.digest,
              ),
            )
            .map((finding) => finding.id)
        : [],
    );
    const gateContractFindings = (findings: Finding[]) => {
      if (!docsContract) return findings;
      const retained = findings.filter(
        (finding) => !contractFindingIds.has(finding.id) || docsContractOwns(docsContract, finding),
      );
      const dropped = findings.length - retained.length;
      if (dropped) {
        const diagnostic = `Documentation-contract ownership: dropped ${dropped} relocated verifier findings`;
        diagnostics.push(diagnostic);
        human?.(diagnostic);
      }
      return retained;
    };
    if (profile.verify) {
      stage(progress, opts, "verify", "start");
      sink?.emit({ type: "stage.started", stage: "verify" });
      const memoModel = await verifierMemoModel(runner, models.verifier as string);
      const memoState = state;
      try {
        verified = await runVerifyStage(
          input,
          review.findings,
          runner,
          models.verifier as string,
          {
            learnings: promptLearnings,
            toolHints: packContext.toolHints,
          },
          {
            maxParallel: profile.max_parallel,
            signal,
            captureDispositions: true,
            ...(decision ? { decision } : {}),
            ...(documentation ? { documentation } : {}),
            onProgress: (event) => {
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
            ...(memoState && memoModel
              ? {
                  memo: {
                    repo: repoKey,
                    model: memoModel,
                    memo: {
                      lookup: (key) => memoState.lookupVerdict(key),
                      store: (entry) => memoState.upsertVerdict(entry),
                      warn: human,
                    },
                  },
                }
              : {}),
          },
        );
        verified.findings = gateContractFindings(verified.findings);
      } catch (error) {
        const partial = partialVerify(error);
        if (!partial) throw error;
        partial.findings = gateContractFindings(partial.findings);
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
          ...(gate.task_counts.completed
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
            : []),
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
        failureAttempts =
          review.attempts + partial.attempts + (documentation?.attempt_costs?.length ?? 0) + gateAttempts();
        failureSteps = review.steps + partial.steps + gateSteps();
        failureStats = {
          ...failureStats,
          ...mergeGateTaskCounts(
            {
              planned: completion.task_counts.planned + documentationTasks.planned,
              completed: completion.task_counts.completed + documentationTasks.completed,
              successful: completion.task_counts.successful + documentationTasks.successful,
              failed: completion.task_counts.failed + documentationTasks.failed,
            },
            gate,
          ),
          tokens_est:
            review.tokens_est + partial.tokens_est + (documentation?.tokens_est ?? 0) + gate.tokens_est,
          ...accounting,
          ...(accounting.cache_detail_complete === false
            ? {}
            : { cached_input_tokens: accounting.tokens_cache_read }),
          cost_usd: accounting.unpriced_models.length ? null : accounting.cost_usd,
          cost_complete: accounting.cost_complete,
        };
        // biome-ignore lint/performance/noDelete: unknown cache aliases must be absent, including inherited checkpoints.
        if (accounting.cache_detail_complete === false) delete failureStats.cached_input_tokens;
        throw error;
      }
    } else {
      verified = skipVerifyStage(review.findings);
      verified.findings = gateContractFindings(verified.findings);
    }
    throwIfAborted(signal);
    const runCompletion = completeRun(review, verified);
    let effectiveStatus: "completed" | "partial" =
      builtinStaticFailed ||
      runCompletion.status === "partial" ||
      !gate.usageComplete ||
      gate.task_counts.failed > 0 ||
      documentationTasks.failed > 0
        ? "partial"
        : "completed";
    const taskCounts = mergeGateTaskCounts(
      {
        planned: runCompletion.task_counts.planned + documentationTasks.planned,
        completed: runCompletion.task_counts.completed + documentationTasks.completed,
        successful: runCompletion.task_counts.successful + documentationTasks.successful,
        failed: runCompletion.task_counts.failed + documentationTasks.failed,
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
        gate.task_counts.completed,
      review.steps + verified.steps + gateSteps(),
      true,
    );
    if (verificationCostRefusal) return verificationCostRefusal;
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
    // Scoring requires PR mode, full scope, and a PR number; local runs have no golden.
    // Keep null metrics while recording predictions for bench record.
    const benchMetrics: BenchmarkMetrics = {
      bench_recall: null,
      bench_precision: null,
      bench_coverage: null,
      bench_golden_digest: null,
      bench_status: null,
    };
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
    } else if (
      opts.mode !== "scan" &&
      profile.verify &&
      freshReviewRuns > 0 &&
      documentationContributorsForRun.length > 0
    ) {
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
    const benchmarkFindings = [
      ...staticResults.flatMap((result) => result.findings),
      ...risk.findings,
      ...(effectiveStatus === "partial" ? review.findings : qualifiedCompletion.findings),
    ];
    if (state && opts.mode !== "scan" && (effectiveStatus === "completed" || benchmarkFindings.length > 0)) {
      const benchmark = await captureBenchmarkSnapshot({
        runId,
        repo: repoKey,
        pr: null,
        mode: input.mode === "staged" ? "staged" : "branch",
        scope: "local",
        headSha: input.head_sha,
        baseSha: input.base_sha,
        sourceRoot: input.cwd,
        targetRoot: repo,
        findings: benchmarkFindings,
        ...(opts.now ? { capturedAt: opts.now() } : {}),
        complete: effectiveStatus === "completed",
        ...(effectiveStatus === "partial" ? { reasons: ["prediction snapshot incomplete"] } : {}),
      });
      state.recordBenchmarkSnapshot({ snapshot: benchmark.snapshot, metrics: benchMetrics });
    }
    if (cachePlan.active && state && !review.infrastructureErrors?.length) {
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
    }
    stage(progress, opts, "filter", "start");
    sink?.emit({ type: "stage.started", stage: "filter" });
    for (const failure of verified.failures) human?.(`Verifier failed open: ${failure.message}`);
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
      (opts.config.review.walkthrough ? 1 : 0);
    const equivalenceBaseAccounting = cumulativeReviewAccounting();
    const equivalenceAdapter = createEquivalenceExecution({
      runner,
      verified,
      taskCounts,
      base: {
        chargeable: equivalenceBaseChargeable,
        tokens_est: review.tokens_est + (documentation?.tokens_est ?? 0) + gate.tokens_est,
        ...(equivalenceBaseAccounting.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: equivalenceBaseAccounting.tokens_cache_read }),
        attempts: review.attempts + (documentation?.attempt_costs?.length ?? 0) + gateAttempts(),
        steps: review.steps + gateSteps() + (documentation?.usage.turns ?? 0),
      },
      run: {
        id: runId,
        repoKey,
        profile: profile.name,
        chunks: plan.chunks,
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
        ...(opts.mode !== "scan" && state ? { rejected: state.rejectedFingerprints(repoKey) } : {}),
        posted: new Set(),
        maxInline: Number.MAX_SAFE_INTEGER,
        inlineMinSeverity: opts.config.review.inline_min_severity,
        nitpicks,
        riskReport: risk.report,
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
          review.tokens_est + verified.tokens_est + (documentation?.tokens_est ?? 0) + gate.tokens_est,
      },
      equivalenceBaseChargeable + duplicateCheck.stats.requests,
      taskCounts.planned,
      review.attempts + verified.attempts + gateAttempts() + (documentation?.attempt_costs?.length ?? 0),
      failureSteps,
      true,
    );
    if (equivalenceCostRefusal) return equivalenceCostRefusal;
    const filtered = duplicateCheck.filtered;
    if (duplicateCheck.stats.status === "incomplete") effectiveStatus = "partial";
    human?.(
      `Duplicate checking: ${duplicateCheck.stats.status}; ${duplicateCheck.stats.requests} request(s), ${duplicateCheck.stats.omitted_pairs} omitted pair(s).`,
    );
    stage(progress, opts, "filter", "end");
    sink?.emit({
      type: "stage.completed",
      stage: "filter",
      counts: { findings: filtered.findings.length },
    });
    const fix = opts.fixPrompt
      ? renderFixPrompt({
          repo: repoKey,
          base: input.base_sha,
          head: input.head_sha,
          findings: filtered.findings,
        })
      : undefined;
    // Walkthrough runs after normal review/filter stages; its failure is output-only.
    let walkthroughAbort: unknown;
    const walkthrough = opts.config.review.walkthrough
      ? await (async () => {
          sink?.emit({ type: "stage.started", stage: "walkthrough" });
          try {
            const result = await runWalkthrough(
              input,
              runner,
              models.verifier as string,
              wholeComparisonPack(input).text,
              { signal, timeoutMs: opts.config.engine.task_timeout_ms },
            );
            sink?.emit({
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
            sink?.emit({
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
    const instances = review.instances ?? [];
    const prefix = prefixCache;
    const accounting = aggregateRunCosts(instances, models, opts.config.prices, [
      ...(gate.planned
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
        : []),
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
    if (fatalRunCode(walkthroughAbort)) {
      failureAttempts =
        review.attempts +
        verified.attempts +
        (documentation?.attempt_costs?.length ?? 0) +
        (walkthrough?.attempts ?? 0) +
        gateAttempts();
      failureSteps += walkthrough?.usage.turns ?? 0;
      failureStats = {
        ...failureStats,
        ...accounting,
        planned: taskCounts.planned + 1,
        completed: taskCounts.completed + 1,
        successful: taskCounts.successful,
        failed: taskCounts.failed + 1,
        tokens_est:
          review.tokens_est + verified.tokens_est + (documentation?.tokens_est ?? 0) + gate.tokens_est,
        ...(accounting.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: accounting.tokens_cache_read }),
        cost_usd: accounting.unpriced_models.length ? null : accounting.cost_usd,
        models,
      };
      // biome-ignore lint/performance/noDelete: unknown cache aliases must be absent, including inherited checkpoints.
      if (accounting.cache_detail_complete === false) delete failureStats.cached_input_tokens;
      throw walkthroughAbort;
    }
    const finalDocumentation = documentationOutput({
      enabled: opts.config.documentation.enabled,
      ...(documentationResult ? { inventory: documentationResult } : {}),
      ...(qualified ? { qualification: qualified } : {}),
      findings: filtered.findings,
    });
    sink.emit({ type: "documentation.updated", documentation: finalDocumentation });
    const approval = decideApproval({
      mode: opts.config.github.approve,
      status: effectiveStatus,
      findings: approvalFindings,
    });
    const report = await writeMarkdownReport(
      reportRepo,
      input,
      filtered.findings,
      [
        selectionText(selection.excluded, diagnostics),
        `Duplicate checking: ${duplicateCheck.stats.status}; ${duplicateCheck.stats.requests} request(s), ${duplicateCheck.stats.selected_pairs} selected pair(s), ${duplicateCheck.stats.omitted_pairs} omitted, ${duplicateCheck.stats.merged} merged. ${duplicateCheck.stats.reasons?.join("; ") ?? ""}`,
        fix,
      ]
        .filter(Boolean)
        .join("\n\n"),
      {
        enabled: opts.config.output.footer,
        url: opts.config.output.footer_url,
        label: opts.config.output.footer_label,
        runId,
      },
      filtered.nitpicks,
      {
        profile,
        chunks: plan.chunks,
        chunksReused: cacheAccounting.cache.reused,
        cache: cacheAccounting.cache,
        tasksReused: cacheAccounting.tasks_reused,
        tasksTotal: cacheAccounting.tasks_total,
        samples: cacheAccounting.tasks_total,
        prefixCacheHits: prefix.measured ? prefix.hits : undefined,
        prefixCacheMeasured: prefix.measured || undefined,
        instances,
        skipped: review.skipped,
        models,
        prices: opts.config.prices,
        accounting,
        ...(opts.config.review.gate === "on"
          ? { gate: { skipped: gate.skipped, light: gate.light, memoHits: gate.memo_hits } }
          : {}),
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
        unverified: !profile.verify,
      },
      completion.cacheRuns,
      finalDocumentation,
      staticChecks,
      walkthrough?.rows,
      approval,
    );
    await recordMemoryHits(
      memory,
      filtered.suppressed.map((item) => item.learning_id),
      human,
    );
    const text = [
      renderTerminal(
        filtered.findings,
        report.path,
        filtered.nitpicks,
        completion.cacheRuns,
        !profile.verify,
        approval,
      ),
      reusedText(verified.reused),
      fix,
    ]
      .filter(Boolean)
      .join("\n\n");
    if (outputFormat === "text") out?.(text);
    const findingExitCode = failOn && hasAtOrAbove(filtered.findings, failOn) ? 1 : 0;
    const exitCode = effectiveStatus === "partial" ? Math.max(findingExitCode, 2) : findingExitCode;
    const finalCache = cacheAccounting;
    const cacheLine = renderCacheDiagnostic(
      finalCache.cache,
      finalCache.tasks_reused,
      finalCache.tasks_total,
    );
    if (cacheLine) human?.(cacheLine);
    const prefixCacheLine = renderPrefixCacheDiagnostic(prefix.hits, prefix.measured);
    if (prefixCacheLine) human?.(prefixCacheLine);
    const invalidVerifierLocations = invalidVerifierLocationCounts(verified.dispositions);
    const stats = {
      tokens_est:
        review.tokens_est +
        verified.tokens_est +
        (documentation?.tokens_est ?? 0) +
        (walkthrough?.tokens_est ?? 0) +
        gate.tokens_est,
      chunks_reused: finalCache.cache.reused,
      ...finalCache,
      ...accounting,
      ...(accounting.cache_detail_complete === false
        ? {}
        : { cached_input_tokens: accounting.tokens_cache_read }),
      cost_usd: accounting.unpriced_models.length ? null : accounting.cost_usd,
      findings_n: filtered.findings.length,
      static_checks: staticChecks,
      task_counts: taskCounts,
      attempts:
        review.attempts +
        verified.attempts +
        (documentation?.attempt_costs?.length ?? 0) +
        (walkthrough?.attempts ?? 0) +
        gate.task_counts.completed,
      steps: failureSteps + (walkthrough?.usage.turns ?? 0),
      failures: [
        ...(review.failures ?? []).map((failure) => ({
          stage: `review:${failure.source}`,
          message: failure.message,
        })),
        ...verified.failures.map((failure) => ({ stage: "verify", message: failure.message })),
      ],
      models,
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
      dropped_low: filtered.droppedLow,
      inline_overflow: filtered.inlineOverflow.length,
      ...(prefix.measured ? { prefix_cache_hits: prefix.hits, prefix_cache_measured: prefix.measured } : {}),
      ...benchMetrics,
      timed_out: review.instances?.filter((instance) => instance.timed_out === true).length ?? 0,
      finalized_after_cap:
        review.instances?.filter((instance) => instance.finalized_after_cap === true).length ?? 0,
    };
    const outputStats = {
      ...stats,
      duplicate_check: duplicateCheck.stats,
      ...(approval ? { approval } : {}),
    };
    failureAttempts = stats.attempts;
    failureSteps = stats.steps;
    failureStats = {
      ...stats,
      planned: taskCounts.planned,
      completed: taskCounts.completed,
      successful: taskCounts.successful,
      failed: taskCounts.failed,
      profile: profile.name,
      chunks: plan.chunks,
      samples: finalCache.tasks_total,
      ...(review.instances ? { instances: review.instances } : {}),
      ...(review.skipped ? { skipped: review.skipped } : {}),
    };
    if (walkthroughAbort) throw walkthroughAbort;
    if (opts.mode === "scan" && opts.onScanPersist && state) {
      try {
        const outcome = await opts.onScanPersist({
          runId,
          repo,
          head: input.head_sha,
          files: input.changed_files,
          exclusions: (input as ScanInput).exclusions,
          findings: filtered.findings,
          complete: effectiveStatus === "completed",
          reportPath: report.path,
          state,
          now: opts.now ?? (() => new Date().toISOString()),
          ...(signal ? { signal } : {}),
        });
        if (outcome?.issues?.diagnostics.length) {
          human?.(
            `Scan issues: ${outcome.issues.failed} failed; ${bound(outcome.issues.diagnostics.join("; "))}`,
          );
        }
      } catch (error) {
        opts.stderr?.(`Local report: ${report.path}`);
        throw error;
      }
    }
    if (state?.getRun(runId)?.status === "running")
      state.finishRun(runId, {
        status: effectiveStatus,
        ...taskCounts,
        tokens_est: stats.tokens_est,
        ...accounting,
        ...(stats.cached_input_tokens === undefined
          ? {}
          : { cached_input_tokens: stats.cached_input_tokens }),
        findings_n: stats.findings_n,
        profile: profile.name,
        chunks: plan.chunks,
        chunks_reused: finalCache.cache.reused,
        ...finalCache,
        samples: finalCache.tasks_total,
        ...(review.instances ? { instances: review.instances } : {}),
        timed_out: stats.timed_out,
        finalized_after_cap: stats.finalized_after_cap,
        ...(review.skipped ? { skipped: review.skipped } : {}),
        models,
        verifier_reused: verified.reused,
        dropped_low: stats.dropped_low,
        inline_overflow: stats.inline_overflow,
        ...(prefix.measured
          ? { prefix_cache_hits: prefix.hits, prefix_cache_measured: prefix.measured }
          : {}),
        ...benchMetrics,
      });
    const final = finalOutput(
      runId,
      opts.mode,
      repoKey,
      input,
      profile,
      plan,
      filtered.findings,
      review.skipped ?? {},
      outputStats,
      exitCode,
      finalDocumentation,
      effectiveStatus,
    );
    if (outputFormat === "json") out?.(serializeFinalJson(final));
    for (const finding of filtered.findings) {
      const ruleText = ruleTextFor(finding);
      const cacheRunId = completion.cacheRuns.get(finding.id);
      const chunkId = completion.attributions.get(finding.id);
      const rerunRef = chunkId && rerunRefs.get(chunkId);
      sink?.emit({
        type: "finding.added",
        finding,
        ...(ruleText ? { rule_text: ruleText } : {}),
        ...(chunkId && rerunRef ? { chunk_id: chunkId, manifest_digest: rerunRef.digest } : {}),
        ...(cacheRunId ? { cache_run_id: cacheRunId } : {}),
      });
    }
    terminalEmitted = true;
    sink?.emit({
      type: "run.completed",
      stats: toOutputStats(outputStats),
      exit_code: exitCode,
      ...(effectiveStatus === "partial" ? { status: effectiveStatus } : {}),
    });
    return {
      exitCode,
      reportPath: report.path,
      findings: filtered.findings.length,
      ...(effectiveStatus === "partial" ? { runStatus: effectiveStatus } : {}),
    };
  } catch (error) {
    const status = isAbort(error, activeSignal) ? "aborted" : "failed";
    const failure =
      gate.failure ??
      (fatalRunCode(error) ? (partialReview(error)?.failure ?? partialVerify(error)?.failure) : undefined);
    const taskCounts = failureStats
      ? {
          planned: failureStats.planned ?? plannedRuns,
          completed: failureStats.completed ?? 0,
          successful: failureStats.successful ?? 0,
          failed: failureStats.failed ?? 0,
        }
      : mergeGateTaskCounts(
          {
            planned: Math.max(0, plannedRuns - gate.task_counts.planned),
            completed: 0,
            successful: 0,
            failed: 0,
          },
          gate,
        );
    const terminalStats = toOutputStats({
      ...(failureStats ?? {
        ...emptyStats(cacheAccounting),
        ...gateAccounting,
        ...(prefixCache?.measured
          ? { prefix_cache_hits: prefixCache.hits, prefix_cache_measured: prefixCache.measured }
          : {}),
      }),
      ...(!modelExecutionStarted ? noModelAccounting : {}),
      task_counts: taskCounts,
      static_checks: staticChecks,
      attempts: failureAttempts,
      steps: failureSteps,
    });
    if (state?.getRun(runId)?.status === "running")
      try {
        if (failureStats) state.finishRun(runId, { status, chunks: plannedChunks, ...failureStats });
        else
          state.finishRun(runId, {
            status,
            ...gateAccounting,
            ...(!modelExecutionStarted ? noModelAccounting : {}),
            chunks: plannedChunks,
            chunks_reused: cacheAccounting.cache.reused,
            ...cacheAccounting,
            samples: cacheAccounting.tasks_total,
            ...(prefixCache?.measured
              ? {
                  prefix_cache_hits: prefixCache.hits,
                  prefix_cache_measured: prefixCache.measured,
                }
              : {}),
          });
      } catch (finishError) {
        human?.(`Run finalization failed: ${bound(message(finishError))}`);
      }
    if (sink && !terminalEmitted) {
      try {
        if (!runStarted && (planned || status === "failed")) emitStarted?.();
        if (runStarted) {
          terminalEmitted = true;
          sink.emit({
            type: "run.failed",
            ...(failure ? { failure } : {}),
            ...(status === "aborted" ? { status } : {}),
            error: bound(status === "aborted" ? abortMessage(error, activeSignal) : message(error)),
            stats: terminalStats,
          });
        }
      } catch (sinkError) {
        human?.(`Failed to emit terminal event: ${bound(message(sinkError))}`);
      }
    }
    throw status === "aborted" ? (activeSignal?.reason ?? error) : error;
  } finally {
    if (
      state &&
      typeof state.getRun === "function" &&
      typeof state.abortRun === "function" &&
      state.getRun(runId)?.status === "running"
    )
      try {
        state.abortRun(runId, {
          ...(!modelExecutionStarted ? noModelAccounting : {}),
          ...(prefixCache?.measured
            ? { prefix_cache_hits: prefixCache.hits, prefix_cache_measured: prefixCache.measured }
            : {}),
        });
      } catch (error) {
        human?.(`Run finalization failed: ${bound(message(error))}`);
      }
    try {
      await input?.cleanup();
    } catch (error) {
      human?.(`Cleanup failed: ${bound(message(error))}`);
    }
    lifecycle?.dispose();
    ownedState?.close();
  }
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
function planText(
  profile: string,
  reason: string,
  plan: {
    chunks: number;
    reviewers: string[];
    runnable: readonly { reviewer: string }[];
    reviewRuns: number;
  },
  cap: string,
): string {
  const taskCounts = new Map<string, number>();
  for (const task of plan.runnable) taskCounts.set(task.reviewer, (taskCounts.get(task.reviewer) ?? 0) + 1);
  const tasks = [...taskCounts].map(([reviewer, count]) => `${reviewer} ${count}`).join(", ") || "none";
  return `Plan: profile ${profile} (${reason}), ${plan.chunks} chunks, ${plan.reviewers.length} reviewers, routed tasks: ${tasks}, ${cap} → ${plan.reviewRuns} review runs + verify`;
}

export function planCapText(
  input: Parameters<typeof effectiveToolReadBudget>[0],
  chunks: ReviewChunk[],
  profile: Parameters<typeof effectiveToolReadBudget>[2] & {
    reviewers: Reviewer[];
    max_turns?: Partial<Record<Reviewer, number>>;
    task_timeout_ms?: ReviewerSamples;
  },
  classifications: NonNullable<Parameters<typeof effectiveToolReadBudget>[1]["classifications"]>,
): string {
  const caps = new Set(
    profile.reviewers.flatMap((reviewer) =>
      chunks.map((chunk) => {
        const budget = effectiveToolReadBudget(input, { chunk, reviewer, classifications }, profile);
        return `${profile.max_turns?.[reviewer] ?? budget + 5}/${profile.task_timeout_ms?.[reviewer] ?? 300_000}`;
      }),
    ),
  );
  if (caps.size === 1) {
    const [turns, timeout] = [...caps][0]?.split("/") ?? [];
    return `cap: ${turns} turns / ${Number(timeout) / 1000} s`;
  }
  return "cap: varies";
}
function stage(
  progress: ((text: string) => void) | undefined,
  opts: LocalReviewOptions,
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
export async function safeRepoKey(repo: string): Promise<string> {
  try {
    return parseGithubOrigin(await git(repo, ["config", "--get", "remote.origin.url"]));
  } catch {
    return `local/${createHash("sha1").update(repo).digest("hex").slice(0, 12)}`;
  }
}

async function prepareLocalInput(repo: string, opts: LocalReviewOptions): Promise<PreparedReviewInput> {
  if (opts.mode === "scan") return prepareScanInput(repo);
  if (opts.mode === "branch") return prepareBranchInput(repo, opts.ref);
  if (opts.mode === "commit") {
    if (!opts.ref) throw new Error("commit ref required");
    return prepareCommitInput(repo, opts.ref);
  }
  if (opts.mode === "changes") return prepareAllChangesInput(repo);
  return prepareStagedInput(repo);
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
  mode: LocalReviewOptions["mode"],
  repo: string,
  input: PreparedReviewInput,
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
    run: { id, mode, repo, base_sha: input.base_sha, head_sha: input.head_sha },
    profile: { name: profile.name, reason: profile.reason },
    plan: outputPlan(plan),
    findings,
    skipped,
    stats,
    exit_code: exitCode,
    ...(input.hunks.length === 0 ? { reviewed_files: 0, nothing_reviewed: true } : {}),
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
function parseSeverity(value?: string): Severity | undefined {
  if (!value) return undefined;
  if (["critical", "high", "medium", "low"].includes(value)) return value as Severity;
  throw new Error(`invalid severity: ${value}`);
}
function bound(value: string): string {
  return value.replace(/\s+/g, " ").slice(0, 500);
}
function emptyStats(cacheAccounting: CacheAccounting): OutputStats {
  return { tokens_est: 0, chunks_reused: cacheAccounting.cache.reused, ...cacheAccounting, findings_n: 0 };
}
export function normalizeScanFindingIds(
  input: ReviewInput,
  review: Awaited<ReturnType<typeof runConfiguredReviews>>,
): Awaited<ReturnType<typeof runConfiguredReviews>> {
  const contributors = review.attribution?.contributors ?? {};
  const fields = (finding: Finding) => [
    finding.file,
    finding.kind,
    finding.severity,
    finding.rule_id ?? "",
    finding.line,
    finding.end_line ?? finding.line,
    finding.source,
    finding.title,
    finding.body,
    finding.suggestion ?? "",
  ];
  const task = (finding: Finding) => {
    const identity = contributors[finding.id]?.[0]?.identity;
    return {
      chunk_id: identity?.chunk_id ?? review.attributions.get(finding.id)?.chunk_id ?? "",
      reviewer: identity?.reviewer ?? finding.source,
      sample_index: identity?.sample_index ?? 0,
    };
  };
  const ordered = review.findings.slice().sort((a, b) => {
    const left = task(a);
    const right = task(b);
    return Buffer.compare(
      Buffer.from([left.chunk_id, left.reviewer, left.sample_index, ...fields(a)].join("\0")),
      Buffer.from([right.chunk_id, right.reviewer, right.sample_index, ...fields(b)].join("\0")),
    );
  });
  const attributions = new Map<string, { chunk_id: string }>();
  const contributorEntries: [
    string,
    { raw_id: string; identity: NonNullable<(typeof contributors)[string]>[number]["identity"] }[],
  ][] = [];
  const findings = ordered.map((finding, ordinal) => {
    const identity = task(finding);
    const id = createHash("sha256")
      .update(
        [
          "scan-finding/v2",
          input.head_sha,
          identity.chunk_id,
          identity.reviewer,
          identity.sample_index,
          ...fields(finding),
          ordinal,
        ].join("\0"),
      )
      .digest("hex");
    attributions.set(id, { chunk_id: identity.chunk_id });
    const contributorsForFinding = contributors[finding.id];
    if (contributorsForFinding) contributorEntries.push([id, contributorsForFinding]);
    return { ...finding, id };
  });
  const attribution = review.attribution
    ? { ...review.attribution, contributors: Object.fromEntries(contributorEntries) }
    : undefined;
  return { ...review, findings, attributions, ...(attribution ? { attribution } : {}) };
}
function isAbort(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === "AbortError";
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function abortMessage(error: unknown, signal?: AbortSignal): string {
  return message(signal?.reason ?? (error instanceof Error ? error.cause : undefined) ?? error);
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
