import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { type Config, type RepoConfig, defaultConfigDir } from "../config.ts";
import { preparePrInput } from "../input/pr.ts";
import type { HindsightClient } from "../memory/hindsight.ts";
import { LearningStore } from "../memory/learnings.ts";
import { resolveEffectiveModels } from "../model-overrides.ts";
import type { DecisionClient } from "../runner/decision.ts";
import { createDecisionClient } from "../runner/decision-factory.ts";
import type { Runner } from "../runner/runner.ts";
import { DecisionCoordinator } from "../stages/decision-coordinator.ts";
import {
  type DecisionCalibration,
  canonicalJson,
  readDecisionCalibration,
} from "../stages/decision-state.ts";
import type { FeedbackState, StateDb } from "../state/db.ts";
import type { Learning, LearningScope, ModelStats, Outcome } from "../types.ts";
import {
  type PrRef,
  type ReviewThread,
  type ThreadComment,
  type VcsProvider,
  isResolvePermissionError,
} from "../vcs/provider.ts";
import { classifyBatch, directiveScope, extractLearningCandidate, lineTouched } from "./classify.ts";
import { isCommandReply } from "./commands.ts";
import { findingFromThread } from "./finding.ts";
import { isPrivilegedActor, isRevuAuthored as isRevuAuthoredComment, isTrustedActor } from "./trust.ts";

export interface FeedbackResult {
  status: "ok" | "partial";
  processed: number;
  trusted: number;
  ignored: number;
  actionable: number;
  acked: number;
  resolved: number;
  learned: number;
  questions: number;
  diagnostics: string[];
}
export interface FeedbackOptions {
  repoPath: string;
  repoKey: string;
  pr: number;
  config: Config;
  configDir?: string;
  provider: VcsProvider;
  db: StateDb;
  runner?: Runner | undefined;
  store?: LearningStore | undefined;
  memory?: HindsightClient | undefined;
  repoConfig?: RepoConfig | undefined;
  stdout?: ((text: string) => void) | undefined;
  expectedBotLogin?: string | undefined;
  modelOverrides?: Partial<ModelStats> | undefined;
  classifierModel?: string | undefined;
  decisionClient?: DecisionClient | null | undefined;
  decisionCalibration?: DecisionCalibration[] | undefined;
}
const ack = "<!-- revu:ack -->";
const marker = /<!--\s*revu:(?:[0-9a-f]{40}|summary|ack|still-present:[0-9a-f]{40})\s*-->/i;

export async function runFeedback(opts: FeedbackOptions): Promise<FeedbackResult> {
  const diagnostics: string[] = [];
  const result: FeedbackResult = {
    status: "ok",
    processed: 0,
    trusted: 0,
    ignored: 0,
    actionable: 0,
    acked: 0,
    resolved: 0,
    learned: 0,
    questions: 0,
    diagnostics,
  };
  const ref = { repo: opts.repoKey, number: opts.pr };
  const owner = randomUUID();
  if (!opts.db.claimFeedback({ repo: opts.repoKey, pr: opts.pr, owner })) {
    partial(result, "feedback already running for PR");
    return result;
  }
  let worktree: Awaited<ReturnType<typeof preparePrInput>> | undefined;
  try {
    const repoCfg = opts.repoConfig ?? repoConfigFor(opts.config, opts.repoPath);
    const teachers = new Set((repoCfg?.teachers ?? []).map(norm));
    const expectedBotLogin = await resolveExpectedBotLogin(opts, result);
    if (opts.config.github.auth === "app" && !expectedBotLogin) return result;
    const decisionEnabled =
      opts.config.decisions.backend !== "off" && opts.config.decisions.reply.mode !== "off";
    let decisionClient = opts.decisionClient;
    if (decisionEnabled && decisionClient === undefined)
      try {
        decisionClient = createDecisionClient(opts.config.decisions, {
          warn: (message) => decisionWarning(diagnostics, message),
        });
      } catch {
        decisionWarning(diagnostics, "decision backend unavailable");
      }
    const decision = decisionEnabled
      ? new DecisionCoordinator({
          client: decisionClient ?? null,
          config: opts.config.decisions,
          calibration:
            opts.decisionCalibration ?? (await readDecisionCalibration(opts.configDir ?? defaultConfigDir())),
          recorder: opts.db,
          repo: opts.repoKey,
          runId: null,
          warn: (message) => decisionWarning(diagnostics, message),
        })
      : undefined;
    const listed = await opts.provider.listThreads(ref);
    if (listed.status !== "ok") {
      result.status = "partial";
      result.diagnostics.push(...listed.notes.map(bound));
      return result;
    }
    let pr: Awaited<ReturnType<typeof opts.provider.prInfo>>;
    try {
      pr = await opts.provider.prInfo(ref);
    } catch (error) {
      partial(result, `pr info lookup failed: ${message(error)}`);
      return result;
    }
    const permissions = new Map<string, boolean>();
    const cwd = async () => {
      worktree ??= await preparePrInput(opts.repoPath, ref, opts.provider, { full: true });
      return worktree.cwd;
    };
    for (const thread of listed.threads.sort(threadOrder)) {
      if (!opts.db.renewFeedbackClaim({ repo: opts.repoKey, pr: opts.pr, owner })) {
        partial(result, "feedback claim lost");
        break;
      }
      try {
        await processThread({
          opts,
          ref,
          repoCfg,
          thread,
          prAuthor: pr.author,
          teachers,
          permissions,
          cwd,
          result,
          expectedBotLogin,
          owner,
          decision,
        });
      } catch (error) {
        partial(result, `thread ${thread.id} failed: ${message(error)}`);
      }
    }
  } finally {
    try {
      opts.db.releaseFeedbackClaim({ repo: opts.repoKey, pr: opts.pr, owner });
    } catch (error) {
      partial(result, `feedback claim release failed: ${message(error)}`);
    }
    await worktree?.cleanup();
  }
  for (const diagnostic of diagnostics) opts.stdout?.(diagnostic);
  return result;
}
async function resolveExpectedBotLogin(opts: FeedbackOptions, result: FeedbackResult) {
  if (opts.expectedBotLogin) return opts.expectedBotLogin;
  if (opts.config.github.auth !== "app") return undefined;
  try {
    return await opts.provider.currentUser();
  } catch (error) {
    partial(result, `app identity lookup failed: ${error instanceof Error ? error.name : "error"}`);
    return undefined;
  }
}

async function processThread(input: {
  opts: FeedbackOptions;
  ref: PrRef;
  repoCfg: RepoConfig | undefined;
  thread: ReviewThread;
  prAuthor: string;
  teachers: Set<string>;
  permissions: Map<string, boolean>;
  cwd: () => Promise<string>;
  result: FeedbackResult;
  expectedBotLogin?: string | undefined;
  owner: string;
  decision?: DecisionCoordinator | undefined;
}): Promise<void> {
  const { opts, ref, thread, result } = input;
  if (!thread.fingerprint) return;
  const state = opts.db.lookupFeedbackState({
    repo: opts.repoKey,
    pr: opts.pr,
    fingerprint: thread.fingerprint,
  });
  if (!state) return partial(result, `unknown finding for thread ${thread.id}`);
  const comments = newComments(thread, state, input.expectedBotLogin);
  result.processed += comments.all.length;
  result.ignored += comments.ignored;
  const trusted: ThreadComment[] = [];
  for (const comment of comments.human) {
    if (await isTrusted(comment.author, input)) trusted.push(comment);
    else result.ignored++;
  }
  result.trusted += trusted.length;
  const latest = latestHuman(thread, input.expectedBotLogin);
  if (trusted.length === 0) {
    const command = comments.commands.at(-1);
    if (command) requireAdvance(result, opts.db, opts.repoKey, opts.pr, thread.fingerprint, state, command);
    else if (comments.human.length === 0 && thread.resolved && hasAck(thread) && latest)
      requireAdvance(result, opts.db, opts.repoKey, opts.pr, thread.fingerprint, state, latest);
    return;
  }
  const cursor = trusted[trusted.length - 1];
  if (!cursor) return;
  const classification = await classifyThread({ ...input, state }, trusted);
  if (!classification) return partial(result, `classification failed for thread ${thread.id}`);
  if (!requireClaim(input)) return;
  if (classification.outcome === "open" || classification.outcome === "question") {
    if (
      !requireOutcome(
        result,
        opts.db.updateFindingOutcome({
          repo: opts.repoKey,
          pr: opts.pr,
          fingerprint: thread.fingerprint,
          outcome: classification.outcome,
          outcome_source: classification.source,
        }),
      )
    )
      return;
    if (classification.outcome === "question") result.questions++;
    requireAdvance(result, opts.db, opts.repoKey, opts.pr, thread.fingerprint, state, cursor);
    return;
  }
  if (!requireClaim(input)) return;
  if (
    !requireOutcome(
      result,
      opts.db.updateFindingOutcome({
        repo: opts.repoKey,
        pr: opts.pr,
        fingerprint: thread.fingerprint,
        outcome: classification.outcome,
        outcome_source: classification.source,
        learning_id: state.learning_id,
      }),
    )
  )
    return;
  let learning: Learning | undefined;
  if (!requireClaim(input)) return;
  result.actionable++;
  if (
    (classification.outcome === "rejected" || classification.outcome === "instruction") &&
    !state.learning_id
  ) {
    const extracted = await addLearning(input, state, trusted, classification.outcome);
    learning = extracted.learning;
    if (learning) result.learned++;
  }
  const learningId = learning?.id ?? state.learning_id;
  if (!learning && learningId) learning = await findLearning(input, learningId);
  if (
    learning &&
    !requireOutcome(
      result,
      opts.db.updateFindingOutcome({
        repo: opts.repoKey,
        pr: opts.pr,
        fingerprint: thread.fingerprint,
        outcome: classification.outcome,
        outcome_source: classification.source,
        learning_id: learningId,
      }),
    )
  )
    return;
  if (!requireClaim(input)) return;
  try {
    const retained = await opts.memory?.retainOutcome(
      findingFrom(thread, state),
      classification.outcome,
      classification.note,
    );
    if (retained && !retained.retained)
      partial(result, `hindsight retain failed: ${retained.notes.join("; ") || retained.status}`);
  } catch (error) {
    partial(result, `hindsight retain failed: ${message(error)}`);
  }
  if (!requireClaim(input)) return;
  const fresh = await opts.provider.listThreads(ref);
  if (fresh.status !== "ok") return partial(result, "thread re-read was partial");
  const target = fresh.threads.find((item) => item.id === thread.id);
  if (!target) return partial(result, `thread disappeared: ${thread.id}`);
  const resolveManually = target.viewer_can_resolve === false;
  if (!hasAck(target)) {
    if (!requireClaim(input)) return;
    await opts.provider.reply(ref, thread.id, ackBody(classification.outcome, learning, !target.resolved));
    result.acked++;
  }
  if (!target.resolved && !resolveManually) {
    if (!requireClaim(input)) return;
    try {
      await opts.provider.resolveThread(ref, thread.id);
      result.resolved++;
    } catch (error) {
      if (!isResolvePermissionError(error)) throw error;
      resolutionUnavailable(result, thread.id);
    }
  } else if (resolveManually && !target.resolved) resolutionUnavailable(result, thread.id);
  requireAdvance(result, opts.db, opts.repoKey, opts.pr, thread.fingerprint, state, cursor);
}

async function classifyThread(
  input: {
    opts: FeedbackOptions;
    thread: ReviewThread;
    state: FeedbackState;
    cwd: () => Promise<string>;
    decision?: DecisionCoordinator | undefined;
  },
  comments: ThreadComment[],
) {
  const explicit = await classifyBatch({
    thread: input.thread,
    comments,
    cwd: input.opts.repoPath,
    runner: undefined,
    model: classifierModel(input.opts),
  });
  if (explicit) return { ...explicit, source: "reply_explicit" as const };
  const reply = input.decision
    ? await input.decision.ask(
        "reply",
        `${input.opts.repoKey}#${input.opts.pr}#${input.thread.id}#${input.thread.fingerprint ?? ""}`,
        replyDecisionState(input.opts, input.thread, input.state, comments),
      )
    : undefined;
  const selected = selectReplyDecision(
    reply?.answer,
    input.opts.config.decisions.reply.threshold,
    input.decision?.model,
  );
  if (selected) {
    input.decision?.markUsed(reply?.rowId ?? null);
    return { ...selected, source: "reply_decision" as const };
  }
  if (input.opts.runner) {
    const modeled = await classifyBatch({
      thread: input.thread,
      comments,
      cwd: await input.cwd(),
      runner: input.opts.runner,
      model: classifierModel(input.opts),
    });
    if (modeled) {
      input.decision?.label(reply?.rowId ?? null, modeled.outcome, "llm");
      return { ...modeled, source: "reply_llm" as const };
    }
  }
  const original = input.thread.comments[0];
  const originalLine = original?.original_start_line ?? original?.original_line;
  if (!input.thread.resolved || !original?.original_commit_id || !originalLine) return undefined;
  return (await lineTouched(
    await input.cwd(),
    original.original_commit_id,
    original.path,
    originalLine,
    original.original_line ?? originalLine,
  ))
    ? {
        outcome: "fixed" as const,
        confidence: 1,
        note: "original line changed",
        source: "line_touched" as const,
      }
    : undefined;
}

function selectReplyDecision(
  answer: { probs: Record<string, number> } | { p_true: number } | null | undefined,
  threshold: number,
  model: string | undefined,
) {
  if (!answer || !("probs" in answer)) return undefined;
  const choices = Object.entries(answer.probs).filter(([outcome]) =>
    ["open", "accepted", "fixed", "rejected", "instruction", "question"].includes(outcome),
  );
  const [outcome, confidence] =
    choices.sort(([left, a], [right, b]) => b - a || left.localeCompare(right))[0] ?? [];
  if (
    typeof outcome !== "string" ||
    typeof confidence !== "number" ||
    choices.filter(([, value]) => value === confidence).length !== 1 ||
    confidence < threshold
  )
    return undefined;
  return { outcome: outcome as Outcome, confidence, note: `decision model ${model ?? "unavailable"}` };
}

function replyDecisionState(
  opts: FeedbackOptions,
  thread: ReviewThread,
  feedback: FeedbackState,
  comments: ThreadComment[],
) {
  const finding = findingFromThread(thread, feedback);
  const state: Record<string, unknown> = {
    repo: opts.repoKey,
    pr: opts.pr,
    thread_id: thread.id,
    fingerprint: finding.fingerprint,
    path: finding.file,
    title: finding.title,
    severity: finding.severity,
    rule_id: finding.rule_id ?? null,
    counts: { trusted_replies: comments.length, thread_comments: thread.comments.length },
    replies: [],
  };
  for (const comment of [...comments].sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id.localeCompare(a.id),
  )) {
    const reply = { author: comment.author, time: comment.created_at, body: comment.body };
    if (
      Buffer.byteLength(
        canonicalJson({ ...state, replies: [...(state.replies as unknown[]), reply] }),
        "utf8",
      ) <= 900
    ) {
      (state.replies as unknown[]).push(reply);
      continue;
    }
    let low = 0;
    let high = reply.body.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      const clipped = { ...reply, body: reply.body.slice(0, middle) };
      if (
        Buffer.byteLength(
          canonicalJson({ ...state, replies: [...(state.replies as unknown[]), clipped] }),
          "utf8",
        ) <= 900
      )
        low = middle;
      else high = middle - 1;
    }
    if (low) (state.replies as unknown[]).push({ ...reply, body: reply.body.slice(0, low) });
    break;
  }
  return state;
}

async function addLearning(
  input: {
    opts: FeedbackOptions;
    ref: PrRef;
    repoCfg: RepoConfig | undefined;
    thread: ReviewThread;
    teachers: Set<string>;
    permissions: Map<string, boolean>;
    cwd: () => Promise<string>;
    result: FeedbackResult;
  },
  state: FeedbackState,
  comments: ThreadComment[],
  outcomeValue: Outcome,
): Promise<{ learning?: Learning }> {
  const original = input.thread.comments[0];
  const originalLine = original?.original_start_line ?? original?.original_line;
  if (!original?.original_commit_id || !originalLine || !input.opts.provider.originalRefExcerpt)
    return noLearning(input.result, "original context unavailable");
  const cwd = await input.cwd();
  const excerpt = await input.opts.provider.originalRefExcerpt(input.ref, {
    sha: original.original_commit_id,
    path: original.path,
    original_line: originalLine,
    repoPath: cwd,
  });
  const finding = findingFrom(input.thread, state);
  const candidate = await extractLearningCandidate({
    thread: input.thread,
    comments,
    cwd,
    runner: input.opts.runner,
    model: classifierModel(input.opts),
    excerpt,
    fallback: deterministicLearning(comments),
    originals: [finding.title, finding.body],
  });
  if (!candidate) return noLearning(input.result);
  const latest = comments[comments.length - 1];
  if (!latest) return noLearning(input.result, "learning author unavailable");
  const directive = directiveScope(latest.body);
  const trustedPath = patternFromRuleId(state.rule_id);
  const scope = directive ?? candidate.scope ?? (candidate.kind === "rule" ? "rule" : "file");
  const repoAllowed =
    directive === "repo" &&
    (await isPrivileged(
      latest.author,
      input.teachers,
      input.permissions,
      input.opts.provider,
      input.ref,
      input.result,
    ));
  if (scope === "repo" && !repoAllowed)
    return noLearning(input.result, "repo-scope learning refused: author not privileged");
  if ((scope === "path" || scope === "rule") && !trustedPath)
    return noLearning(input.result, "path/rule-scope learning refused: untrusted rule pattern");
  const pattern =
    scope === "path" || scope === "rule" ? (trustedPath ?? state.file) : patternFor(scope, state.file);
  const kind = outcomeValue === "rejected" && scope !== "repo" ? "exception" : candidate.kind;
  const store =
    input.opts.store ??
    LearningStore.forRepo(input.repoCfg?.learnings ?? "user", input.opts.repoKey, input.opts.repoPath);
  return {
    learning: await store.addLearning({
      kind,
      scope: scope as LearningScope,
      pattern,
      ...(state.rule_id ? { rule_id: state.rule_id } : {}),
      statement: candidate.statement,
      source: { pr: input.opts.pr, thread: input.thread.id, author: latest.author },
    }),
  };
}
async function findLearning(
  input: { opts: FeedbackOptions; repoCfg: RepoConfig | undefined },
  id: string,
): Promise<Learning | undefined> {
  const store =
    input.opts.store ??
    LearningStore.forRepo(input.repoCfg?.learnings ?? "user", input.opts.repoKey, input.opts.repoPath);
  return (await store.list()).find((item) => item.id === id);
}

function classifierModel(opts: FeedbackOptions): string {
  if (opts.classifierModel) return opts.classifierModel;
  const model = resolveEffectiveModels(opts.config, opts.modelOverrides).classifier;
  if (!model) throw new Error("classifier model missing");
  return model;
}

function newComments(thread: ReviewThread, state: FeedbackState, expectedBotLogin?: string | undefined) {
  const after = state.last_seen_at ? Date.parse(state.last_seen_at) : 0;
  const ordered = [...thread.comments].sort(commentOrder);
  const cursorIndex = state.last_seen_comment_id
    ? ordered.findIndex((comment) => comment.id === state.last_seen_comment_id)
    : -1;
  const allSinceCursor =
    cursorIndex >= 0
      ? ordered.slice(cursorIndex + 1)
      : ordered.filter((c) => Date.parse(c.created_at) >= after);
  const all = allSinceCursor.filter((comment) => !isRevuAuthored(comment, expectedBotLogin));
  const commands = all.filter((comment) => isCommandReply(comment.body));
  const human = all.filter((comment) => !isCommandReply(comment.body));
  const ignored = allSinceCursor.length - all.length + commands.length;
  return { all, human, commands, ignored };
}
export function isRevuAuthored(comment: ThreadComment, expectedBotLogin?: string | undefined) {
  return isRevuAuthoredComment(comment, expectedBotLogin);
}
async function isTrusted(
  author: string,
  input: {
    prAuthor: string;
    teachers: Set<string>;
    permissions: Map<string, boolean>;
    opts: FeedbackOptions;
    ref: PrRef;
    result: FeedbackResult;
  },
) {
  return isTrustedActor({
    author,
    prAuthor: input.prAuthor,
    teachers: input.teachers,
    permissions: input.permissions,
    provider: input.opts.provider,
    ref: input.ref,
    onFailure: (detail) => partial(input.result, detail),
  });
}
async function isPrivileged(
  login: string,
  teachers: Set<string>,
  cache: Map<string, boolean>,
  provider: VcsProvider,
  ref: PrRef,
  result: FeedbackResult,
) {
  return isPrivilegedActor({
    author: login,
    teachers,
    permissions: cache,
    provider,
    ref,
    onFailure: (detail) => partial(result, detail),
  });
}
function deterministicLearning(comments: ThreadComment[]) {
  const learn = comments.find((comment) => /@revu\s+learn:/i.test(comment.body));
  const statement = learn?.body.match(/@revu\s+learn:\s*([^\n]+)/i)?.[1]?.trim();
  if (statement) return { kind: "preference" as const, statement };
  const ignore = comments.find((comment) => /^\s*@revu\s+ignore\b/im.test(comment.body));
  if (!ignore) return undefined;
  const reason = ignore.body.replace(/^\s*@revu\s+ignore\b:?/im, "").trim();
  return { kind: "exception" as const, statement: reason || "explicit ignore" };
}
function noLearning(result: FeedbackResult, detail?: string): { learning?: Learning } {
  if (detail) return partial(result, detail) ?? {};
  if (result.diagnostics.length < 20) result.diagnostics.push(bound("no learning extracted"));
  return {};
}
function patternFor(scope: LearningScope, file: string) {
  if (scope === "repo") return "**";
  if (scope === "path") {
    const dir = dirname(file).replace(/\\/g, "/");
    return dir === "." ? "**" : `${dir}/**`;
  }
  return file;
}
function patternFromRuleId(ruleId: string | null): string | undefined {
  const pattern = /^coderabbit:([^#]+)#/.exec(ruleId ?? "")?.[1];
  return pattern && pattern !== "**" && !pattern.startsWith("/") && !pattern.includes("..")
    ? pattern
    : undefined;
}
function latestHuman(thread: ReviewThread, expectedBotLogin?: string | undefined) {
  return [...thread.comments]
    .filter((comment) => !isRevuAuthored(comment, expectedBotLogin))
    .sort((a, b) => -commentOrder(a, b))[0];
}
function hasAck(thread: ReviewThread) {
  return thread.comments.some((comment) => /^\s*<!--\s*revu:ack\s*-->\s*(?:\n|$)/i.test(comment.body));
}
function advance(
  db: StateDb,
  repo: string,
  pr: number,
  fingerprint: string,
  state: FeedbackState,
  comment: ThreadComment,
) {
  const changed = db.advanceFindingCursor({
    repo,
    pr,
    fingerprint,
    expected_last_seen_comment_id: state.last_seen_comment_id,
    expected_last_seen_at: state.last_seen_at,
    last_seen_comment_id: comment.id,
    last_seen_at: comment.created_at,
  });
  if (changed) {
    state.last_seen_comment_id = comment.id;
    state.last_seen_at = new Date(Date.parse(comment.created_at)).toISOString();
  }
  return changed;
}
function requireAdvance(
  result: FeedbackResult,
  db: StateDb,
  repo: string,
  pr: number,
  fingerprint: string,
  state: FeedbackState,
  comment: ThreadComment,
) {
  if (!advance(db, repo, pr, fingerprint, state, comment)) partial(result, "feedback cursor advance lost");
}

function requireOutcome(result: FeedbackResult, receipt: { status: "updated" | "conflict" }) {
  if (receipt.status === "updated") return true;
  partial(result, "feedback outcome update conflicted");
  return false;
}
function requireClaim(input: { opts: FeedbackOptions; result: FeedbackResult; owner: string }) {
  if (input.opts.db.renewFeedbackClaim({ repo: input.opts.repoKey, pr: input.opts.pr, owner: input.owner }))
    return true;
  partial(input.result, "feedback claim lost");
  return false;
}
const findingFrom = findingFromThread;

export { findingFromThread };

function ackBody(outcomeValue: Outcome, learning: Learning | undefined, resolveManually = false) {
  const manual = resolveManually
    ? "\nResolve manually if automatic resolution is unavailable or rejected."
    : "";
  if (learning) {
    return `${ack}
Noted. Learned: ${learning.statement}
Scope: ${learning.scope} ${learning.pattern}
Undo: revu learnings rm ${learning.id}${manual}`;
  }
  return `${ack}
Noted. Recorded ${outcomeValue}.${manual}`;
}
function partial<T>(result: FeedbackResult, note: string): T | undefined {
  result.status = "partial";
  if (result.diagnostics.length < 20) result.diagnostics.push(bound(note));
  return undefined;
}
function decisionWarning(diagnostics: string[], note: string): void {
  const bounded = bound(note);
  if (diagnostics.length < 20 && !diagnostics.includes(bounded)) diagnostics.push(bounded);
}

function resolutionUnavailable(result: FeedbackResult, threadId: string): void {
  partial(result, `acked, resolve manually: ${threadId}`);
}
function repoConfigFor(config: Config, repoPath: string) {
  return config.repos.find((repo) => repo.path === repoPath);
}
function commentOrder(a: ThreadComment, b: ThreadComment) {
  return Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id);
}
function threadOrder(a: ReviewThread, b: ReviewThread) {
  const at = latestHuman(a)?.created_at ?? "";
  const bt = latestHuman(b)?.created_at ?? "";
  return Date.parse(at) - Date.parse(bt) || a.id.localeCompare(b.id);
}
function norm(value: string) {
  return value.trim().toLowerCase();
}
function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
function bound(value: string) {
  return value.length > 300 ? `${value.slice(0, 300)}…` : value;
}
