import {
  type LearningMutationIntent,
  type LearningMutationLock,
  type LearningStore,
  assertLearningMutationLock,
  canonicalLearningPath,
  withMutationLock,
} from "../memory/learnings.ts";
import type { MemoryProvider } from "../memory/provider.ts";
import type { Runner } from "../runner/runner.ts";
import type { PendingTuiAction, StateDb, TuiActionReceipt } from "../state/db.ts";
import type { Finding, Learning } from "../types.ts";
import { type LearningCandidate, extractLearningCandidate } from "./classify.ts";

export type TriageOutcome = "accepted" | "rejected" | "question";
export interface TriageDeps {
  db: StateDb;
  learnings: LearningStore;
  memory: MemoryProvider;
  repo: string;
  cwd: string;
  runner?: Runner;
  model?: string;
}
export interface RejectProposal {
  reason: string;
  candidate: LearningCandidate;
}
export interface ApplyTriageInput {
  requestId: string;
  sessionId: string;
  runId: string;
  findingId: string;
  expectedRevision: number;
  author: string;
  finding: Finding;
  outcome: TriageOutcome;
  reason?: string;
  evidence?: string;
  origin?: "tui" | "cli";
  retention?: "local-only";
  learning?: LearningCandidate;
}

export async function proposeReject(input: {
  finding: Finding;
  reason: string;
  cwd: string;
  runner?: Runner;
  model?: string;
}): Promise<RejectProposal> {
  const reason = input.reason.trim();
  if (!reason) throw new Error("rejection reason is required");
  const candidate = await extractLearningCandidate({
    thread: {
      id: "tui:proposal",
      fingerprint: input.finding.fingerprint ?? input.finding.id,
      file: input.finding.file,
      line: input.finding.line,
      resolved: false,
      comments: [],
    },
    comments: [],
    cwd: input.cwd,
    runner: input.runner,
    model: input.model ?? "",
    excerpt: {
      status: "missing",
      sha: "",
      path: input.finding.file,
      original_line: input.finding.line,
      start_line: input.finding.line,
      end_line: input.finding.line,
      text: input.finding.body,
    },
    fallback: { kind: "preference", statement: reason },
  });
  return { reason, candidate: candidate ?? { kind: "preference", statement: reason } };
}

export async function applyTriage(deps: TriageDeps, input: ApplyTriageInput): Promise<TuiActionReceipt> {
  const completed = await withMutationLock(deps.learnings.path, async (locked) => {
    const request = { ...input, learningStorePath: assertLearningMutationLock(locked) };
    const prepared = deps.db.prepareTuiAction({ ...request, request }, locked);
    if (prepared.status !== "pending" || !prepared.actionId) return prepared;
    return await finishActionLocked(deps, locked, prepared.actionId);
  });
  if (completed.status === "committed" && completed.actionId)
    await sync(deps, actionFor(deps, completed.actionId));
  return completed;
}

export async function undoLastTriage(
  deps: TriageDeps,
  input: { sessionId: string },
): Promise<TuiActionReceipt> {
  const completed = await withMutationLock(deps.learnings.path, async (locked) => {
    const prepared = deps.db.prepareLastTuiUndo({ repo: deps.repo, sessionId: input.sessionId }, locked);
    if (!prepared.actionId || !prepared.claimToken || prepared.status !== "pending") return prepared;
    return await finishActionLocked(deps, locked, prepared.actionId, prepared.claimToken);
  });
  if (completed.status === "committed" && completed.actionId)
    await sync(deps, actionFor(deps, completed.actionId));
  return completed;
}

export async function recoverTriage(
  deps: TriageDeps,
  only?: { requestId: string },
): Promise<TuiActionReceipt> {
  const storePath = await canonicalLearningPath(deps.learnings.path);
  // Journal paths are already canonical lock identities. Never resolve or lock a journal-supplied path.
  const scopedActions = () =>
    deps.db.listPendingTuiActions(deps.repo).filter((action) => {
      const input = parseInput(action.request_json);
      if (only && (input?.requestId !== only.requestId || input.origin !== "cli")) return false;
      const path = input?.learningStorePath;
      return typeof path !== "string" || path.length === 0 || path === storePath;
    });
  const initial = scopedActions();
  const invalid = initial.find((action) => {
    const path = parseInput(action.request_json)?.learningStorePath;
    return typeof path !== "string" || path.length === 0;
  });
  if (invalid) return { status: "conflict", actionId: invalid.id, error: "learning store changed" };
  if (initial.length === 0) return { status: "committed" };
  const recovered = await withMutationLock(deps.learnings.path, async (locked) => {
    assertLearningMutationLock(locked, storePath);
    const syncIds = new Set<string>();
    let result: TuiActionReceipt = { status: "committed" };
    while (true) {
      const actions = scopedActions().sort((a, b) => Number(b.cleanup_pending) - Number(a.cleanup_pending));
      const invalid = actions.find((action) => {
        const path = parseInput(action.request_json)?.learningStorePath;
        return typeof path !== "string" || path.length === 0;
      });
      if (invalid)
        return {
          result: { status: "conflict" as const, actionId: invalid.id, error: "learning store changed" },
          syncIds: [...syncIds],
        };
      for (const action of actions)
        if ((action.phase === "committed" || action.phase === "undone") && !action.cleanup_conflict)
          syncIds.add(action.id);
      const action = actions.find(
        (item) =>
          !item.cleanup_conflict &&
          (item.cleanup_pending || item.phase === "prepared" || item.phase === "undoing"),
      );
      if (!action) return { result, syncIds: [...syncIds] };
      result = await finishActionLocked(deps, locked, action.id);
      if (result.status !== "committed") return { result, syncIds: [...syncIds] };
    }
  });
  for (const actionId of recovered.syncIds) await sync(deps, actionFor(deps, actionId));
  return recovered.result;
}

async function finishActionLocked(
  deps: TriageDeps,
  locked: LearningMutationLock,
  actionId: string,
  heldToken?: string,
): Promise<TuiActionReceipt> {
  const action = deps.db.listPendingTuiActions(deps.repo).find((item) => item.id === actionId);
  if (!action) return { status: "failed", actionId, error: "triage action not found" };
  const input = parseInput(action.request_json);
  if (!input || typeof input.learningStorePath !== "string" || input.learningStorePath.length === 0)
    return { status: "conflict", actionId, error: "learning store changed" };
  try {
    assertLearningMutationLock(locked, input.learningStorePath);
  } catch {
    return { status: "conflict", actionId, error: "learning store changed" };
  }
  const token = heldToken ?? deps.db.claimTuiAction(actionId, locked);
  if (!token) return { status: "pending", actionId, error: "action busy" };
  try {
    if (action.cleanup_pending) return await cleanup(deps, locked, action, token);
    if (action.phase === "prepared") return await applyClaimed(deps, locked, action.id, token, input);
    if (action.phase === "undoing") return await undoClaimed(deps, locked, action, token);
    return { status: "pending", actionId, error: "action busy" };
  } finally {
    deps.db.releaseTuiAction(actionId, token, locked);
  }
}

async function applyClaimed(
  deps: TriageDeps,
  locked: LearningMutationLock,
  actionId: string,
  token: string,
  input: StoredTriageInput,
): Promise<TuiActionReceipt> {
  let intent = parseIntent(
    deps.db.listPendingTuiActions(deps.repo).find((item) => item.id === actionId)?.learning_json,
  );
  try {
    if (input.outcome === "rejected" && !intent) {
      if (!input.learning)
        return deps.db.abortTuiAction(actionId, token, locked, "rejection learning is required");
      const learning = await plannedLearning(deps, locked, input, actionId);
      intent = await deps.learnings.planLocked(locked, learning);
      const journal = deps.db.recordTuiLearning(actionId, token, toJournalIntent(intent));
      if (journal.status !== "pending") return journal;
    }
    if (intent) {
      const ensured = await deps.learnings.ensureLocked(locked, intent);
      if (ensured === "conflict") {
        deps.db.markTuiCleanup(actionId, token, locked, toJournalIntent(intent), "learning intent conflict");
        return { status: "conflict", actionId, error: "learning intent conflict" };
      }
    }
    return deps.db.commitTuiAction(actionId, token, locked);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!intent) return deps.db.abortTuiAction(actionId, token, locked, message);
    const cleanup = deps.db.markTuiCleanup(actionId, token, locked, toJournalIntent(intent), message);
    return cleanup.status === "pending"
      ? { status: "failed", actionId, error: message }
      : {
          status: "failed",
          actionId,
          error: `${message}; cleanup state: ${cleanup.error ?? cleanup.status}`,
        };
  }
}

async function undoClaimed(
  deps: TriageDeps,
  locked: LearningMutationLock,
  action: PendingTuiAction,
  token: string,
): Promise<TuiActionReceipt> {
  const intent = parseIntent(action.learning_json);
  if (intent) {
    const removed = await deps.learnings.removeIntentLocked(locked, intent);
    if (removed === "changed") {
      deps.db.releaseTuiUndo(action.id, token, locked, "learning changed");
      return { status: "conflict", actionId: action.id, error: "learning changed" };
    }
  }
  const committed = deps.db.commitTuiUndo(action.id, token, locked);
  return committed;
}

async function cleanup(
  deps: TriageDeps,
  locked: LearningMutationLock,
  action: PendingTuiAction,
  token: string,
): Promise<TuiActionReceipt> {
  const intent = parseIntent(action.learning_json);
  if (!intent) return deps.db.resolveTuiCleanup(action.id, token, locked);
  const removed = await deps.learnings.removeIntentLocked(locked, intent);
  return deps.db.resolveTuiCleanup(action.id, token, locked, removed === "changed");
}

async function plannedLearning(
  deps: TriageDeps,
  locked: LearningMutationLock,
  input: StoredTriageInput,
  actionId: string,
): Promise<Learning> {
  const candidate = input.learning;
  if (!candidate) throw new Error("rejection learning is required");
  const ids = (await deps.learnings.list()).map((item) => Number(item.id.slice(2))).filter(Number.isFinite);
  const next = Math.max(0, ...ids) + 1;
  if (next > 9999) throw new Error("learning id space exhausted");
  return {
    id: `L-${String(next).padStart(4, "0")}`,
    kind: candidate.kind,
    statement: candidate.statement,
    scope: candidate.scope ?? "file",
    pattern: candidate.pattern ?? input.finding.file,
    ...(candidate.rule_id ? { rule_id: candidate.rule_id } : {}),
    source: {
      pr: 0,
      thread: `${input.origin ?? "tui"}:${actionId}`,
      author: input.author,
      origin: input.origin ?? "tui",
    },
    hits: 0,
    last_hit: null,
    created: new Date().toISOString(),
  };
}

async function sync(deps: TriageDeps, action: PendingTuiAction | undefined): Promise<void> {
  if (!action) return;
  const phase = action.phase === "undone" ? "undo" : action.phase === "committed" ? "apply" : undefined;
  if (
    !phase ||
    ((phase === "apply" ? action.apply_synced : action.undo_synced) && action.retention_version >= 2)
  )
    return;
  if (!deps.db.ownsTuiSync(action.id, phase)) return;
  const input = parseInput(action.request_json);
  if (!input || !deps.db.ownsTuiSync(action.id, phase)) return;
  if (input.origin === "cli") {
    if (input.retention !== "local-only") throw new Error("invalid CLI retention policy");
    // SQLite outcome is authoritative. This flag means local synchronization complete, not external retention.
    const receipt = deps.db.recordTuiSync({ actionId: action.id, kind: phase, synced: true });
    if (receipt.status !== "committed") throw new Error("CLI local synchronization pending");
    return;
  }
  const outcome = phase === "undo" ? parseBefore(action.before_json) : input.outcome;
  const learning = parseIntent(action.learning_json)?.learning.id;
  const result = await deps.memory.retainOutcome(deps.repo, input.finding, outcome, undefined, {
    source: "tui",
    actionId: action.id,
    runId: input.runId,
    targetFingerprint: action.fingerprint,
    author: input.author,
    phase,
    ...(learning ? { learning } : {}),
  });
  if (deps.db.ownsTuiSync(action.id, phase))
    deps.db.recordTuiSync({
      actionId: action.id,
      kind: phase,
      synced: result.retained,
      error: result.notes.join("; ") || null,
    });
}

type StoredTriageInput = ApplyTriageInput & { learningStorePath?: string };
function actionFor(deps: TriageDeps, actionId: string): PendingTuiAction | undefined {
  return deps.db.listPendingTuiActions(deps.repo).find((item) => item.id === actionId);
}
function toJournalIntent(intent: LearningMutationIntent): { version: 1; record: Learning; hash: string } {
  return { version: 1, record: intent.learning, hash: intent.recordHash };
}
function parseIntent(value: string | null | undefined): LearningMutationIntent | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as { record?: Learning; hash?: string };
    return parsed.record?.id && typeof parsed.hash === "string"
      ? { learning: parsed.record, recordHash: parsed.hash }
      : undefined;
  } catch {
    return undefined;
  }
}
function parseInput(value: string): StoredTriageInput | undefined {
  try {
    const stored = JSON.parse(value) as { request?: unknown; origin?: unknown };
    const input = (stored.request ?? stored) as StoredTriageInput;
    if (stored.origin !== undefined && stored.origin !== "tui" && stored.origin !== "cli") return undefined;
    if (stored.origin === "cli" && (input.origin !== "cli" || input.retention !== "local-only"))
      return undefined;
    if (input.origin !== undefined && input.origin !== "cli" && input.origin !== "tui") return undefined;
    return input?.finding ? input : undefined;
  } catch {
    return undefined;
  }
}
function parseBefore(value: string): "open" | TriageOutcome {
  try {
    return (JSON.parse(value) as { outcome?: TriageOutcome | null }).outcome ?? "open";
  } catch {
    return "open";
  }
}
