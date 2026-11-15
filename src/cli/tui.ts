import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";
import { sanitizedGitEnv } from "../child-env.ts";
import type { Config, RepoConfig } from "../config.ts";
import { materializeRecordedInput } from "../input/git.ts";
import type { PreparedPrInput } from "../input/pr.ts";
import { canonicalLearningPath } from "../memory/learnings.ts";
import { type OutputEvent, validateOutputEvent } from "../output/protocol.ts";
import { expandPath } from "../path.ts";
import { buildMemoryProvider } from "../providers.ts";
import { createRunner } from "../runner/routing.ts";
import { type RunSummary, StateDb } from "../state/db.ts";
import {
  type DashboardModel,
  type FindingDetailResult,
  type RunViewModel,
  type TuiAppOptions,
  runTuiApp,
} from "../tui/app.ts";
import { type TuiState, initialTuiState, reduceEvent, replayStoredEvents } from "../tui/events.ts";
import type { Theme, ThemePicker } from "../tui/theme.ts";
import type { Finding } from "../types.ts";
import { resolveLearningContext } from "./learning-context.ts";
import { applyLearningPromotion, assessLearningConflicts, previewLearningPromotion } from "./learnings.ts";
import { runLocalReview } from "./local.ts";
import { runPrReview } from "./pr.ts";
import { createTuiAskCallbacks } from "./tui-ask.ts";
import { createTuiLearningCallbacks } from "./tui-learnings.ts";
import { createTuiRerunCallbacks } from "./tui-rerun.ts";
import { copyFixPrompt, openInEditor } from "./tui-system-actions.ts";
import { createTriageCallbacks } from "./tui-triage.ts";

type TuiAppRunner = (options: TuiAppOptions) => Promise<void>;

export interface TuiStateStore {
  listRuns(input?: { repo?: string; sinceDays?: number }): RunSummary[];
  findRunsByPrefix?(prefix: string, repo?: string): RunSummary[];
  listOutputEvents(
    runId: string,
    input?: { after?: number; limit?: number },
  ): ReturnType<StateDb["listOutputEvents"]>;
  close(): void;
  getRun?(id: string): ReturnType<StateDb["getRun"]>;
}

export interface TuiCliOptions {
  state?: TuiStateStore;
  runId?: string;
  attach?: boolean;
  repo?: string;
  renderer?: TuiAppOptions["renderer"];
  runApp?: TuiAppRunner;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
  pollMs?: number;
  attachTimeoutMs?: number;
  now?: () => number;
  onAttachStatus?: (status: "waiting" | "preparing" | RunSummary["status"]) => void;
  signal?: AbortSignal;
  learningCounts?: Record<string, number>;
  repoPaths?: Record<string, string>;
  /** Trusted runtime-only alias owner paths, never reconstructed from stored run keys. */
  learningOwners?: Record<string, string>;
  doctorSummary?: string;
  loadLearningCounts?: () => Promise<Record<string, number>>;
  loadDoctorSummary?: () => Promise<string>;
  onQuit?: () => void;
  readFile?: typeof readFile;
  realpath?: typeof realpath;
  stat?: typeof stat;
  gitShow?: (spec: string, repo: string) => Promise<string>;
  /** CLI-owned configuration used to construct live action callbacks. */
  config?: Config;
  configDir?: string;
  theme: Theme;
  themePicker: ThemePicker;
}

export interface LiveTuiOptions extends Omit<TuiCliOptions, "runId" | "attach"> {
  runId?: string;
  review: (input: { runId: string; state: StateDb; signal: AbortSignal }) => Promise<unknown>;
}

export function dashboardFor(
  runs: RunSummary[],
  learningCounts: Record<string, number> = {},
  doctorSummary = "state: connected",
  progressByRunId: Record<string, { completed: number; planned: number }> = {},
): DashboardModel {
  return {
    runs: runs.map((run) => ({
      ...run,
      tokens: run.tokens_input + run.tokens_cache_read + run.tokens_output,
      ...(run.completed === undefined || run.successful === undefined || run.failed === undefined
        ? {}
        : {
            task_counts: {
              planned: run.planned,
              completed: run.completed,
              successful: run.successful,
              failed: run.failed,
            },
          }),
      ...(progressByRunId[run.id] ? { progress: progressByRunId[run.id] } : {}),
    })),
    learningCounts,
    doctorSummary,
  };
}

const MAX_EVENTS = 10_000;
const OUTPUT_EVENT_TYPES = new Set<OutputEvent["type"]>([
  "run.started",
  "stage.started",
  "stage.completed",
  "task.completed",
  "documentation.updated",
  "finding.added",
  "retry",
  "heartbeat",
  "run.skipped",
  "run.completed",
  "run.failed",
]);

function normalizeLegacyStoredEvent(item: unknown): unknown {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  if (!isRecord(item) || !isRecord(item.event)) return item;
  const event = item.event;
  if (event.type === "documentation.updated") {
    const documentation = event.documentation;
    if (!isRecord(documentation) || !isRecord(documentation.diagnostics)) return item;
    const diagnostics = documentation.diagnostics;
    if (!isRecord(diagnostics.suppression_reasons)) return item;
    const reasons = diagnostics.suppression_reasons;
    const missing = [
      "malformed_invalid_json",
      "malformed_not_array_or_length",
      "malformed_candidate_ids",
    ].filter((key) => !Object.hasOwn(reasons, key));
    if (!missing.length) return item;
    return {
      ...item,
      event: {
        ...event,
        documentation: {
          ...documentation,
          diagnostics: {
            ...diagnostics,
            suppression_reasons: { ...reasons, ...Object.fromEntries(missing.map((key) => [key, 0])) },
          },
        },
      },
    };
  }
  if (event.type !== "run.aborted") return item;
  const reason = typeof event.reason === "string" ? event.reason.slice(0, 500) : "aborted";
  const stats = isRecord(event.stats)
    ? {
        ...event.stats,
        task_counts: event.stats.task_counts ?? {
          planned: 0,
          completed: 0,
          successful: 0,
          failed: 0,
        },
      }
    : event.stats;
  return { ...item, event: { ...event, type: "run.failed", status: "aborted", error: reason, stats } };
}

function validateStoredEvent(
  item: unknown,
  runId: string,
  previousSequence: number,
): ReturnType<StateDb["listOutputEvents"]>[number] {
  const normalized = normalizeLegacyStoredEvent(item);
  if (!normalized || typeof normalized !== "object")
    throw new Error(`run ${runId} has malformed event record`);
  const record = normalized as { sequence?: unknown; event?: unknown };
  if (!record.event || typeof record.event !== "object") throw new Error(`run ${runId} has malformed event`);
  const event = record.event as { type?: unknown; ts?: unknown; run_id?: unknown };
  if (typeof event.type !== "string" || typeof event.ts !== "string" || typeof event.run_id !== "string")
    throw new Error(`run ${runId} has malformed event`);
  if (!OUTPUT_EVENT_TYPES.has(event.type as OutputEvent["type"]))
    throw new Error(`run ${runId} has unknown event type: ${event.type}`);
  if (event.run_id !== runId) throw new Error(`run ${runId} has malformed event`);
  if (record.sequence !== previousSequence + 1)
    throw new Error(`run ${runId} has non-contiguous event history`);
  validateOutputEvent(record.event as OutputEvent);
  return normalized as ReturnType<StateDb["listOutputEvents"]>[number];
}

export function readAllEvents(
  state: Pick<TuiStateStore, "listOutputEvents">,
  runId: string,
  after = 0,
): ReturnType<StateDb["listOutputEvents"]> {
  const events: ReturnType<StateDb["listOutputEvents"]> = [];
  let sequence = after;
  for (;;) {
    const page = state.listOutputEvents(runId, { after: sequence, limit: 1_000 });
    for (const item of page) {
      const validated = validateStoredEvent(item, runId, sequence);
      events.push(validated);
      sequence = validated.sequence;
      if (events.length > MAX_EVENTS) throw new Error(`run ${runId} event history exceeds ${MAX_EVENTS}`);
    }
    if (page.length < 1_000) return events;
  }
}

export function runningProgressFor(
  state: Pick<TuiStateStore, "listOutputEvents">,
  run: RunSummary,
): { completed: number; planned: number } | undefined {
  if (run.status !== "running") return undefined;
  const replayed = replayStoredEvents(readAllEvents(state, run.id));
  if (!replayed.run || replayed.run.run_id !== run.id) return undefined;
  return {
    completed: replayed.review.completed + replayed.verifier.completed,
    planned: replayed.review.total + replayed.verifier.total,
  };
}

function dashboardFromState(
  state: Pick<TuiStateStore, "listRuns" | "listOutputEvents">,
  opts: Omit<TuiCliOptions, "theme" | "themePicker">,
  onError: (error: unknown) => void,
  cache = new Map<string, { state: TuiState; sequence: number }>(),
): DashboardModel {
  const runs = state.listRuns(opts.repo ? { repo: opts.repo } : {}).filter((run) => run.mode !== "ask");
  const ids = new Set(runs.map((run) => run.id));
  for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
  const progressByRunId: Record<string, { completed: number; planned: number }> = {};
  for (const run of runs) {
    if (run.status !== "running") continue;
    try {
      const cached = cache.get(run.id) ?? { state: initialTuiState(), sequence: 0 };
      for (const item of readAllEvents(state, run.id, cached.sequence)) {
        cached.state = reduceEvent(cached.state, item.event);
        cached.sequence = item.sequence;
      }
      cache.set(run.id, cached);
      if (cached.state.run?.run_id === run.id)
        progressByRunId[run.id] = {
          completed: cached.state.review.completed + cached.state.verifier.completed,
          planned: cached.state.review.total + cached.state.verifier.total,
        };
    } catch (error) {
      onError(error);
    }
  }
  return dashboardFor(runs, opts.learningCounts, opts.doctorSummary, progressByRunId);
}

export function replayRun(state: Pick<TuiStateStore, "listOutputEvents">, runId: string): RunViewModel {
  let events: ReturnType<StateDb["listOutputEvents"]>;
  try {
    events = readAllEvents(state, runId);
  } catch (error) {
    throw new Error(`run ${runId} has malformed event history: ${String(error)}`);
  }
  if (events.length === 0) throw new Error(`run ${runId} has no stored event history`);
  const replayed = replayStoredEvents(events);
  if (!replayed.run) throw new Error(`run ${runId} has malformed event history`);
  return { runId, state: replayed };
}

export function safeRepoPath(repo: string, file: string): string | undefined {
  if (!file || isAbsolute(file) || /^[A-Za-z]:[\\/]/.test(file) || file.startsWith("~")) return undefined;
  const root = resolve(repo);
  const path = resolve(root, file);
  return path === root || path.startsWith(root + sep) ? path : undefined;
}

const MAX_GIT_OUTPUT_BYTES = 1_048_576;
const MAX_GIT_ERROR_BYTES = 8_192;

async function readGitStream(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error("git show output exceeds limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(output);
}

export async function gitShow(spec: string, repo: string): Promise<string> {
  const proc = Bun.spawn(["git", "show", "--no-ext-diff", spec], {
    cwd: repo,
    env: sanitizedGitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const reads = [
    readGitStream(proc.stdout, MAX_GIT_OUTPUT_BYTES),
    readGitStream(proc.stderr, MAX_GIT_ERROR_BYTES),
    proc.exited,
  ] as const;
  try {
    const [stdout, stderr, exitCode] = await Promise.all(reads);
    if (exitCode !== 0) throw new Error(`git show failed: ${stderr || `exit ${exitCode}`}`);
    return stdout;
  } catch (error) {
    proc.kill();
    await Promise.allSettled(reads);
    throw error;
  }
}

export async function excerptFor(
  finding: Finding,
  input: {
    repo: string;
    mode?: string;
    terminal?: boolean;
    headSha?: string;
    readFile?: typeof readFile;
    realpath?: typeof realpath;
    stat?: typeof stat;
    gitShow?: (spec: string, repo: string) => Promise<string>;
  },
): Promise<FindingDetailResult> {
  const candidate = safeRepoPath(input.repo, finding.file);
  if (!candidate) return {};
  let text: string;
  if (input.mode === "changes") {
    if (input.terminal) throw new Error("excerpt unavailable for historical changes run");
    const resolveRealpath = input.realpath ?? realpath;
    const root = await resolveRealpath(input.repo);
    const target = await resolveRealpath(candidate);
    if (!(await (input.stat ?? stat)(target)).isFile())
      throw new Error("excerpt unavailable: target is not a regular file");
    if (!target.startsWith(root + sep)) throw new Error("excerpt unavailable: target escapes repository");
    text = await (input.readFile ?? readFile)(target, "utf8");
  } else if (input.mode === "staged") {
    if (input.terminal) throw new Error("excerpt unavailable for historical staged run");
    text = await (input.gitShow ?? gitShow)(`:${finding.file}`, input.repo);
  } else if (input.mode === "branch" || input.mode === "pr" || input.mode === "commit") {
    if (!input.headSha) throw new Error(`excerpt unavailable: ${input.mode} run has no head SHA`);
    text = await (input.gitShow ?? gitShow)(`${input.headSha}:${finding.file}`, input.repo);
  } else {
    throw new Error("excerpt unavailable: run mode is missing");
  }
  const lines = text.split("\n");
  const startLine = Math.max(1, finding.line - 10);
  return {
    excerpt: { startLine, text: lines.slice(startLine - 1, finding.line + 10).join("\n") },
  };
}

export async function detailFor(
  finding: Finding,
  input: Parameters<typeof excerptFor>[1] & { ruleText?: string },
): Promise<FindingDetailResult & { error?: string }> {
  const metadata = {
    ...(input.ruleText ? { ruleText: input.ruleText } : {}),
    ...(finding.verifier_reason ? { verifierReason: finding.verifier_reason } : {}),
  };
  try {
    return { ...metadata, ...(await excerptFor(finding, input)) };
  } catch (error) {
    return {
      ...metadata,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function detailRepo(active: RunViewModel | undefined, opts: TuiCliOptions): string {
  const key = active?.state.run?.repo;
  if (key && opts.repoPaths) {
    const path = opts.repoPaths[key];
    if (!path) throw new Error(`no configured repo path for ${key}`);
    return path;
  }
  return opts.repo ?? process.cwd();
}

function detailInput(active: RunViewModel | undefined, opts: TuiCliOptions) {
  return {
    repo: detailRepo(active, opts),
    ...(active?.state.run?.mode ? { mode: active.state.run.mode } : {}),
    terminal: Boolean(active?.state.terminal),
    ...(active?.state.run?.head_sha ? { headSha: active.state.run.head_sha } : {}),
    ...(opts.readFile ? { readFile: opts.readFile } : {}),
    ...(opts.realpath ? { realpath: opts.realpath } : {}),
    ...(opts.stat ? { stat: opts.stat } : {}),
    ...(opts.gitShow ? { gitShow: opts.gitShow } : {}),
  };
}

function actionCallbacks(
  state: StateDb,
  opts: TuiCliOptions,
): Pick<
  TuiAppOptions["callbacks"],
  "onTriage" | "onSystem" | "onOpenInEditor" | "onLearnings" | "onRerun" | "onAsk"
> {
  if (!opts.config)
    return {
      onRerun: {
        rerunChunk: async () => ({
          status: "failed",
          message: "exact rerun unavailable: review entry point cannot consume the recorded chunk",
        }),
      },
    };
  const config = opts.config;
  const repoPath = (repo: string) => {
    const path = opts.repoPaths?.[repo];
    if (!path) throw new Error(`repository unavailable: no configured checkout for ${repo}`);
    return path;
  };
  const repoConfig = (path: string): RepoConfig | undefined =>
    config.repos.find((item) => opts.repoPaths?.[expandPath(item.path)] === path);
  const learningContexts = new Map<string, ReturnType<typeof resolveLearningContext>>();
  const learningContext = (repo: string, run?: Pick<RunSummary, "id" | "repo" | "mode">) => {
    const key = `${repo}:${run?.id ?? "dashboard"}`;
    const existing = learningContexts.get(key);
    if (existing) return existing;
    const owner = opts.learningOwners?.[repo];
    const local = run && ["branch", "staged", "commit", "changes"].includes(run.mode);
    const pending = resolveLearningContext({
      config,
      cwd: owner ?? repoPath(repo),
      repoKey: repo,
      canonical: !owner && (!run || Boolean(local)),
      gitRootPatterns: Boolean(local || (!run && owner)),
    });
    learningContexts.set(key, pending);
    pending.catch(() => learningContexts.delete(key));
    return pending;
  };
  const triageSessions = new Map<string, string>();
  const triageByRun = new Map<string, Promise<ReturnType<typeof createTriageCallbacks>>>();
  const triageFor = (run: Pick<RunSummary, "id" | "repo" | "mode">) => {
    const existing = triageByRun.get(run.id);
    if (existing) return existing;
    const pending = learningContext(run.repo, run).then(async ({ store, repoPath: root }) => {
      const sessionKey = JSON.stringify([run.repo, await canonicalLearningPath(store.path)]);
      let sessionId = triageSessions.get(sessionKey);
      if (!sessionId) {
        sessionId = randomUUID();
        triageSessions.set(sessionKey, sessionId);
      }
      return createTriageCallbacks({
        state,
        sessionId,
        author: process.env.USER ?? "local",
        triage: {
          cwd: repoPath(run.repo),
          learnings: store,
          memory: buildMemoryProvider(config, run.repo, root, repoConfig(repoPath(run.repo)), {
            learningStore: store,
            state,
          }),
          runner: createRunner(config),
          model: config.models.classifier,
        },
      });
    });
    triageByRun.set(run.id, pending);
    pending.catch(() => triageByRun.delete(run.id));
    return pending;
  };
  const findingFor = (ref: { runId: string; id: string }) => {
    const run = state.getRun(ref.runId);
    if (!run) throw new Error("run not found");
    const finding = readAllEvents(state, ref.runId).find(
      (item) =>
        item.event.type === "finding.added" &&
        (item.event.finding.id === ref.id || item.event.finding.fingerprint === ref.id),
    )?.event;
    if (finding?.type !== "finding.added") throw new Error("finding not found for run");
    return { run, finding: finding.finding };
  };
  const learningsByContext = new Map<string, Promise<ReturnType<typeof createTuiLearningCallbacks>>>();
  const learningsFor = (repo: string, runId?: string) => {
    const run = runId ? state.getRun(runId) : undefined;
    if (runId && (!run || run.repo !== repo)) throw new Error("learning run context unavailable");
    const selected = run ?? undefined;
    const key = `${repo}:${selected?.id ?? "dashboard"}`;
    const existing = learningsByContext.get(key);
    if (existing) return existing;
    const pending = learningContext(repo, selected).then((context) =>
      createTuiLearningCallbacks({
        store: context.store,
        previewPromotion: (id) => previewLearningPromotion({ id, config, context }),
        applyPromotion: (preview) => applyLearningPromotion({ preview, config, context }),
        assessConflicts: () => assessLearningConflicts({ config, context, runner: createRunner(config) }),
      }),
    );
    learningsByContext.set(key, pending);
    pending.catch(() => learningsByContext.delete(key));
    return pending;
  };
  const promptFor = (runId: string, ids: string[]) => {
    const run = state.getRun(runId);
    if (!run) throw new Error("run not found");
    const events = readAllEvents(state, runId);
    const started = events.find((item) => item.event.type === "run.started")?.event;
    if (started?.type !== "run.started") throw new Error("run start metadata unavailable");
    const requested = new Set(ids);
    const findings = events.flatMap((item) =>
      item.event.type === "finding.added" && requested.has(item.event.finding.id) ? [item.event.finding] : [],
    );
    if (findings.length !== requested.size) throw new Error("requested finding not found for run");
    const outcomes: Record<string, "accepted" | "rejected" | "fixed" | "question"> = {};
    for (const finding of findings) {
      const outcome = state.getTuiFinding({ runId, findingId: finding.id })?.outcome;
      if (outcome === "accepted" || outcome === "rejected" || outcome === "fixed" || outcome === "question")
        outcomes[finding.id] = outcome;
    }
    return {
      repo: repoPath(run.repo),
      base: started.base_sha ?? "unavailable",
      head: started.head_sha ?? "unavailable",
      findings,
      outcomes,
    };
  };
  return {
    onTriage: {
      loadTriage: async (ref) => (await triageFor(findingFor(ref).run)).loadTriage(ref),
      proposeReject: async (input) => (await triageFor(findingFor(input.finding).run)).proposeReject(input),
      applyTriage: async (input) => (await triageFor(findingFor(input.finding).run)).applyTriage(input),
      undoLast: async (input) => (await triageFor(findingFor(input.finding).run)).undoLast(input),
    },
    onSystem: {
      async copyFixPrompt(ref) {
        const input = promptFor(ref.runId, [ref.id]);
        const result = await copyFixPrompt({ repo: input.repo, selection: "selected", renderInput: input });
        return result.status === "committed"
          ? { status: "committed" as const, destination: result.location, count: 1 }
          : { status: "failed" as const, message: result.message };
      },
      async copyFixPromptAll(ref) {
        const input = promptFor(ref.runId, ref.ids);
        const result = await copyFixPrompt({ repo: input.repo, selection: "all", renderInput: input });
        return result.status === "committed"
          ? { status: "committed" as const, destination: result.location, count: input.findings.length }
          : { status: "failed" as const, message: result.message };
      },
    },
    onOpenInEditor: async (finding) => {
      const runId = opts.runId;
      if (!runId) throw new Error("active run not found");
      const { run } = findingFor({ runId, id: finding.id });
      const repo = repoPath(run.repo);
      const started = readAllEvents(state, runId).find((item) => item.event.type === "run.started")?.event;
      if (started?.type !== "run.started" || !started.head_sha)
        return { opened: false, message: "editor unavailable: recorded run ref unavailable" };
      const mode = started.mode;
      if (mode !== "pr" && mode !== "branch" && mode !== "staged" && mode !== "commit" && mode !== "changes")
        return { opened: false, message: "editor unavailable: recorded run ref unavailable" };
      const ref = started.rerun?.chunks.find((chunk) => "input_ref" in chunk);
      const recorded =
        ref && "input_ref" in ref ? state.getRunInput(runId, run.repo, ref.input_ref) : undefined;
      const source = recorded?.chunks?.[0]?.source;
      const sourceSnapshot = recorded?.source_snapshot;
      if ((mode === "staged" || mode === "changes") && !sourceSnapshot)
        return { opened: false, message: "editor unavailable: immutable recorded input unavailable" };
      if (mode === "commit" && !source)
        return { opened: false, message: "editor unavailable: recorded run ref unavailable" };
      const prepared = await materializeRecordedInput(repo, {
        repo: run.repo,
        cwd: repo,
        mode: mode === "changes" ? "staged" : (source?.mode ?? (mode === "commit" ? "branch" : mode)),
        base_sha: source?.base_sha ?? started.base_sha ?? started.head_sha,
        head_sha: source?.head_sha ?? started.head_sha,
        changed_files: source?.changed_files ?? [],
        hunks: source?.hunks ?? [],
        ...(sourceSnapshot ? { source_snapshot: sourceSnapshot } : {}),
      });
      try {
        const receipt = await openInEditor({ repo: prepared.cwd, file: finding.file, line: finding.line });
        return receipt.status === "committed"
          ? { opened: true, path: receipt.location }
          : { opened: false, message: receipt.message };
      } finally {
        await prepared.cleanup();
      }
    },
    onLearnings: (() => {
      const previews = new Map<string, Awaited<ReturnType<typeof previewLearningPromotion>>>();
      return {
        async loadLearnings(input) {
          return {
            learnings: (await (await learningsFor(input.repo, input.runId)).list()).map(
              ({ learning, recordHash }) => ({
                learning,
                recordHash,
              }),
            ),
          };
        },
        async editLearning(input) {
          const receipt = await (await learningsFor(input.repo, input.runId)).edit({
            id: input.id,
            expectedRecordHash: input.expectedRecordHash,
            fields: { statement: input.statement, scope: input.scope, pattern: input.pattern },
          });
          return receipt.status === "aborted"
            ? { status: "failed" as const, message: receipt.message ?? "learning edit aborted" }
            : { status: receipt.status, ...(receipt.message ? { message: receipt.message } : {}) };
        },
        async removeLearning(input) {
          const receipt = await (await learningsFor(input.repo, input.runId)).remove({
            id: input.id,
            expectedSourceThread: input.expectedSourceThread,
            expectedRecordHash: input.expectedRecordHash,
          });
          return receipt.status === "aborted"
            ? { status: "failed" as const, message: receipt.message ?? "learning removal aborted" }
            : { status: receipt.status, ...(receipt.message ? { message: receipt.message } : {}) };
        },
        async previewPromotion(input) {
          const preview = await (await learningsFor(input.repo, input.runId)).previewPromotion(input.id);
          previews.set(`${input.repo}:${input.runId ?? "dashboard"}:${input.id}`, preview);
          return { diff: preview.diff };
        },
        async applyPromotion(input) {
          const preview = previews.get(`${input.repo}:${input.runId ?? "dashboard"}:${input.id}`);
          if (!preview) return { status: "failed" as const, message: "preview promotion first" };
          const receipt = await (await learningsFor(input.repo, input.runId)).applyConfirmedPromotion({
            preview,
            confirmed: true,
          });
          return receipt.status === "aborted"
            ? { status: "failed" as const, message: receipt.message ?? "learning promotion aborted" }
            : { status: receipt.status, ...(receipt.message ? { message: receipt.message } : {}) };
        },
        async checkConflicts(input) {
          const result = await (await learningsFor(input.repo, input.runId)).conflicts();
          return {
            unavailable: result.status !== "ok",
            hasConflicts: result.conflicts.length > 0,
            details: [
              ...result.conflicts.map((conflict) => `${conflict.id}: ${conflict.reason}`),
              ...(result.reason ? [result.reason] : []),
              ...(result.total === undefined ? [] : [`total=${result.total}`]),
              ...(result.examined === undefined ? [] : [`examined=${result.examined}`]),
              ...(result.truncated ? ["truncated"] : []),
            ],
          };
        },
      };
    })(),
    onAsk: createTuiAskCallbacks({
      state,
      config,
      ...(opts.repo ? { repo: opts.repo } : { repoFor: repoPath }),
    }),
    onRerun: {
      async rerunChunk({ signal, ...ref }) {
        const { run } = findingFor(ref);
        const cwd = repoPath(run.repo);
        return createTuiRerunCallbacks({
          state,
          cwd,
          review: async (request) => {
            const prepared = { ...request.preparedInput, cleanup: async () => undefined };
            if (request.input.mode === "pr") {
              const pr = request.input.pr;
              const targetBaseSha = (request.preparedInput as Partial<PreparedPrInput>).target_base_sha;
              if (!pr || !targetBaseSha) throw new Error("rerun input unavailable");
              return runPrReview({
                number: pr,
                repo: cwd,
                config,
                ...(opts.configDir ? { configDir: opts.configDir } : {}),
                state,
                runId: request.runId,
                profile: request.profile,
                post: false,
                dryRun: true,
                force: false,
                preparedInput: {
                  ...prepared,
                  scope: "full",
                  full_added_lines: request.input.hunks.reduce((lines, hunk) => {
                    lines.set(hunk.file, [...(lines.get(hunk.file) ?? []), ...hunk.added_lines]);
                    return lines;
                  }, new Map<string, number[]>()),
                  target_base_sha: targetBaseSha,
                },
                exactChunks: [request.input],
                signal: request.signal,
              });
            }
            return runLocalReview({
              mode: request.input.mode,
              repo: cwd,
              config,
              ...(opts.configDir ? { configDir: opts.configDir } : {}),
              state,
              runId: request.runId,
              profile: request.profile,
              force: false,
              fresh: true,
              preparedInput: prepared,
              exactChunks: [request.input],
              signal: request.signal,
            });
          },
        }).rerunChunk({ ...ref, signal });
      },
    },
  };
}

export type TuiReviewResult<T> = { status: "completed"; value: T } | { status: "aborted" };

function isAbort(error: unknown, signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  if (error === signal.reason) return true;
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.message === "revu run aborted" || error.message === "run aborted")
  );
}

export function subscribeRun(
  state: Pick<TuiStateStore, "listOutputEvents" | "getRun">,
  runId: string,
  onUpdate: (value: TuiState) => void,
  onError: (error: unknown) => void = () => undefined,
  timers: Pick<TuiCliOptions, "setInterval" | "clearInterval" | "pollMs"> & {
    onAttachStatus?: TuiCliOptions["onAttachStatus"] | undefined;
  } = {},
): () => void {
  let current: TuiState;
  let after: number;
  let eventStarted = false;
  try {
    const events = readAllEvents(state, runId);
    current = replayStoredEvents(events);
    after = events.at(-1)?.sequence ?? 0;
    onUpdate(current);
    eventStarted = Boolean(current.run);
  } catch (error) {
    onError(error);
    return () => undefined;
  }
  const set = timers.setInterval ?? setInterval;
  const clear = timers.clearInterval ?? clearInterval;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) clear(timer);
    timer = undefined;
  };
  const tick = () => {
    if (stopped) return;
    try {
      const next = readAllEvents(state, runId, after);
      if (next.length) {
        after = next.at(-1)?.sequence ?? after;
        for (const item of next) current = reduceEvent(current, item.event);
        onUpdate(current);
        eventStarted ||= Boolean(current.run);
        if (current.terminal) return stop();
      }
      const status = eventStarted ? undefined : state.getRun?.(runId)?.status;
      if (status && status !== "running") {
        timers.onAttachStatus?.(status);
        stop();
      }
    } catch (error) {
      stop();
      onError(error);
    }
  };
  if (!current.terminal) {
    const handle = set(tick, timers.pollMs ?? 500);
    if (stopped || current.terminal) clear(handle);
    else timer = handle;
  }
  return stop;
}

export function subscribeDashboard(
  state: Pick<TuiStateStore, "listRuns" | "listOutputEvents">,
  onUpdate: (dashboard: DashboardModel) => void,
  onError: (error: unknown) => void,
  opts: Omit<TuiCliOptions, "theme" | "themePicker"> = {},
): () => void {
  const set = opts.setInterval ?? setInterval;
  const clear = opts.clearInterval ?? clearInterval;
  let previous = "";
  const cache = new Map<string, { state: TuiState; sequence: number }>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) clear(timer);
    timer = undefined;
  };
  const tick = () => {
    let dashboard: DashboardModel;
    try {
      dashboard = dashboardFromState(state, opts, onError, cache);
    } catch (error) {
      onError(error);
      stop();
      return;
    }
    const next = JSON.stringify(dashboard);
    if (next !== previous) {
      previous = next;
      onUpdate(dashboard);
    }
  };
  tick();
  if (!stopped) timer = set(tick, opts.pollMs ?? 500);
  return stop;
}

export async function runReviewWithTui<T>(
  opts: Omit<LiveTuiOptions, "review"> & {
    review: (input: { runId: string; state: StateDb; signal: AbortSignal }) => Promise<T>;
  },
): Promise<TuiReviewResult<T>> {
  const owned = !opts.state;
  const state = opts.state ?? (await StateDb.open());
  const runId = opts.runId ?? randomUUID();
  const controller = new AbortController();
  let active: RunViewModel = { runId, state: initialTuiState() };
  let outcome: { value: T } | { error: unknown } | undefined;
  let appPending = true;
  let runEvent = false;
  let quit = false;
  const runErrors = new Set<(error: unknown) => void>();
  try {
    const review = opts.review({ runId, state: state as StateDb, signal: controller.signal }).then(
      (value) => {
        outcome = { value };
        return outcome;
      },
      (error) => {
        outcome = { error };
        if (appPending && !runEvent) for (const onError of runErrors) onError(error);
        return outcome;
      },
    );
    try {
      await ((opts.runApp ?? runTuiApp) as TuiAppRunner)({
        syntaxDownloads: opts.config?.tui.syntax_downloads ?? true,
        dashboard: dashboardFromState(state, opts, () => undefined),
        initialRun: active,
        callbacks: {
          onOpenRun: async (id) => {
            active = replayRun(state, id);
            return active;
          },
          onSubscribeRun: (id, update, onError = () => undefined) => {
            runErrors.add(onError);
            if (appPending && !runEvent && outcome && "error" in outcome) onError(outcome.error);
            const unsubscribe = subscribeRun(
              state,
              id,
              (value) => {
                active = { runId: id, state: value };
                if (value.run) runEvent = true;
                update(value);
              },
              onError,
              opts,
            );
            return () => {
              runErrors.delete(onError);
              unsubscribe();
            };
          },
          onSubscribeDashboard: (update, onError) => subscribeDashboard(state, update, onError, opts),
          onFetchFindingDetail: (finding) =>
            detailFor(finding, {
              ...detailInput(active, opts),
              ...(active.state.ruleTextByFindingId[finding.id]
                ? { ruleText: active.state.ruleTextByFindingId[finding.id] }
                : {}),
            }),
          onQuit: () => {
            if (!outcome) {
              quit = true;
              controller.abort();
            }
          },
          ...actionCallbacks(state as StateDb, { ...opts, runId }),
        },
        ...(opts.renderer ? { renderer: opts.renderer } : {}),
        theme: opts.theme,
        themePicker: opts.themePicker,
      });
    } catch (error) {
      appPending = false;
      if (!outcome) controller.abort();
      await review;
      throw error;
    }
    appPending = false;
    const settled = await review;
    if ("error" in settled) {
      if (quit && isAbort(settled.error, controller.signal)) return { status: "aborted" };
      throw settled.error;
    }
    return { status: "completed", value: settled.value };
  } finally {
    if (!outcome) controller.abort();
    if (owned) state.close();
  }
}

async function waitForRunningRun(
  state: Pick<TuiStateStore, "listRuns" | "findRunsByPrefix">,
  opts: Pick<
    TuiCliOptions,
    | "repo"
    | "runId"
    | "setInterval"
    | "clearInterval"
    | "attachTimeoutMs"
    | "now"
    | "signal"
    | "onAttachStatus"
  >,
): Promise<string> {
  const select = () => {
    const prefix = opts.runId;
    if (prefix) {
      const matches = state.findRunsByPrefix
        ? state.findRunsByPrefix(prefix, opts.repo)
        : state.listRuns(opts.repo ? { repo: opts.repo } : {}).filter((run) => run.id.startsWith(prefix));
      if (matches.length > 1) throw new Error("run prefix is ambiguous");
      return matches[0];
    }
    return state
      .listRuns(opts.repo ? { repo: opts.repo } : {})
      .find((run) => run.status === "running" && run.mode !== "ask");
  };
  const initial = select();
  if (initial) {
    opts.onAttachStatus?.(initial.status === "running" ? "preparing" : initial.status);
    return initial.id;
  }
  if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("attach aborted");
  opts.onAttachStatus?.("waiting");
  const clock = opts.now ?? Date.now;
  const started = clock();
  const timeout = opts.attachTimeoutMs ?? 120_000;
  const set = opts.setInterval ?? setInterval;
  const clear = opts.clearInterval ?? clearInterval;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (value: string | Error) => {
      if (settled) return;
      settled = true;
      clear(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (typeof value === "string") resolve(value);
      else reject(value);
    };
    const onAbort = () => finish(opts.signal?.reason ?? new Error("attach aborted"));
    const tick = () => {
      try {
        const run = select();
        if (run) {
          opts.onAttachStatus?.(run.status === "running" ? "preparing" : run.status);
          finish(run.id);
        } else if (clock() - started >= timeout) finish(new Error("timed out waiting for a running run"));
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const timer: ReturnType<typeof setInterval> = set(tick, 1_000);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runTuiCommand(opts: TuiCliOptions): Promise<number> {
  const owned = !opts.state;
  const state = opts.state ?? (await StateDb.open());
  // Polling reads this snapshot; enrichment runs only once, after the first render.
  // Doctor has no AbortSignal API: quit ignores late results, but already-started
  // checks retain their existing timeouts/side effects and may finish after the app.
  // Do not await that work here or turn it into another polling check.
  const dashboardOpts = { ...opts };
  let alive = true;
  let enrichmentStarted = false;
  let enrichmentTimer: ReturnType<typeof setTimeout> | undefined;
  const dashboardListeners = new Set<() => void>();
  const stopEnrichment = () => {
    alive = false;
    if (enrichmentTimer !== undefined) clearTimeout(enrichmentTimer);
    dashboardListeners.clear();
  };
  const startEnrichment = () => {
    if (enrichmentStarted || !alive) return;
    enrichmentStarted = true;
    // Yield a timer turn so loaders cannot block runTuiApp initial rendering.
    enrichmentTimer = setTimeout(() => {
      if (!alive) return;
      const refresh = () => {
        if (alive) for (const listener of dashboardListeners) listener();
      };
      if (opts.loadLearningCounts) {
        void Promise.resolve()
          .then(opts.loadLearningCounts)
          .then((counts) => {
            if (!alive) return;
            dashboardOpts.learningCounts = counts;
            refresh();
          })
          .catch(() => undefined);
      }
      if (opts.loadDoctorSummary) {
        void Promise.resolve()
          .then(opts.loadDoctorSummary)
          .catch(() => "doctor unavailable")
          .then((summary) => {
            if (!alive) return;
            dashboardOpts.doctorSummary = summary;
            refresh();
          })
          .catch(() => undefined);
      }
    }, 0);
    enrichmentTimer.unref();
  };
  try {
    const openRun = (id: string): RunViewModel => {
      try {
        return replayRun(state, id);
      } catch (error) {
        if (error instanceof Error && error.message.endsWith("has no stored event history"))
          return { runId: id, state: initialTuiState() };
        throw error;
      }
    };
    const selected = opts.attach ? await waitForRunningRun(state, opts) : opts.runId;
    let active = selected ? openRun(selected) : undefined;
    await ((opts.runApp ?? runTuiApp) as TuiAppRunner)({
      syntaxDownloads: opts.config?.tui.syntax_downloads ?? true,
      dashboard: dashboardFromState(state, dashboardOpts, () => undefined),
      ...(active ? { initialRun: active } : {}),
      callbacks: {
        onOpenRun: async (id) => {
          active = openRun(id);
          return active;
        },
        onSubscribeRun: (id, update, onError = () => undefined) =>
          subscribeRun(
            state,
            id,
            (value) => {
              active = { runId: id, state: value };
              update(value);
            },
            onError,
            { ...opts, ...(opts.attach && id === selected ? {} : { onAttachStatus: undefined }) },
          ),
        onSubscribeDashboard: (update, onError) => {
          const refresh = () => {
            if (!alive) return;
            try {
              update(dashboardFromState(state, dashboardOpts, onError));
            } catch (error) {
              onError(error);
            }
          };
          dashboardListeners.add(refresh);
          const unsubscribe = subscribeDashboard(state, update, onError, dashboardOpts);
          startEnrichment();
          return () => {
            dashboardListeners.delete(refresh);
            unsubscribe();
          };
        },
        onFetchFindingDetail: (finding) =>
          detailFor(finding, {
            ...detailInput(active, opts),
            ...(active?.state.ruleTextByFindingId[finding.id]
              ? { ruleText: active.state.ruleTextByFindingId[finding.id] }
              : {}),
          }),
        onQuit: () => {
          stopEnrichment();
          opts.onQuit?.();
        },
        ...actionCallbacks(state as StateDb, { ...opts, ...(selected ? { runId: selected } : {}) }),
      },
      ...(opts.renderer ? { renderer: opts.renderer } : {}),
      theme: opts.theme,
      themePicker: opts.themePicker,
    });
    if (!opts.attach) return 0;
    const terminal = active?.state.terminal;
    if (!terminal) return 1;
    if (terminal.type === "run.failed") return terminal.status === "aborted" ? 130 : 1;
    return terminal.status === "partial" ? Math.max(2, terminal.exit_code) : terminal.exit_code;
  } finally {
    stopEnrichment();
    if (owned) state.close();
  }
}
