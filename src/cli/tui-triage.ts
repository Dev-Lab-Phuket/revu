import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { extractLearningCandidate } from "../feedback/classify.ts";
import {
  type ApplyTriageInput,
  type TriageDeps,
  applyTriage,
  recoverTriage,
  undoLastTriage,
} from "../feedback/triage.ts";
import {
  type ChunkRerunManifest,
  type ChunkRerunManifestV3,
  type ReviewChunk,
  reconstructChunk,
  reconstructRecordedChunk,
} from "../input/chunk.ts";
import { materializeRecordedInput } from "../input/git.ts";
import type { StateDb, TuiActionReceipt } from "../state/db.ts";
import type {
  LoadedTriage,
  TriageCallbacks,
  TriageFindingRef,
  TriageLearningProposal,
  TriageReceipt,
} from "../tui/actions.ts";
import type { Finding } from "../types.ts";
import type { OriginalRefExcerpt } from "../vcs/provider.ts";

export interface TriageState {
  getRun: StateDb["getRun"];
  getTuiFinding: StateDb["getTuiFinding"];
  listOutputEvents: StateDb["listOutputEvents"];
  getRunInput: StateDb["getRunInput"];
}

type BackendDeps = TriageDeps;
type BackendInput = ApplyTriageInput;
type StoredEvent = ReturnType<TriageState["listOutputEvents"]>[number];
type ProposalInput = {
  finding: Finding;
  reason: string;
  repo: string;
  events: StoredEvent[];
  state: Pick<TriageState, "getRunInput">;
  runner?: BackendDeps["runner"];
  model?: string;
};

export interface TriageCoordinator {
  recover(deps: BackendDeps): Promise<TuiActionReceipt>;
  propose(input: ProposalInput): Promise<TriageLearningProposal>;
  apply(deps: BackendDeps, input: BackendInput): Promise<TuiActionReceipt>;
  undo(deps: BackendDeps, input: { sessionId: string }): Promise<TuiActionReceipt>;
}

export interface TriageAdapterDeps {
  state: TriageState;
  triage: Omit<TriageDeps, "db" | "repo">;
  sessionId?: string;
  author?: string;
  uuid?: () => string;
  coordinator?: TriageCoordinator;
}

const backend: TriageCoordinator = {
  recover: recoverTriage,
  propose: proposeRecordedReject,
  apply: applyTriage,
  undo: undoLastTriage,
};

export function createTriageCallbacks(deps: TriageAdapterDeps): TriageCallbacks {
  const sessionId = deps.sessionId ?? randomUUID();
  const author = deps.author ?? "local";
  const uuid = deps.uuid ?? randomUUID;
  const coordinator = deps.coordinator ?? backend;
  const resolve = (ref: TriageFindingRef) => resolveFinding(deps.state, ref);
  const backendDeps = (repo: string): BackendDeps => ({
    ...deps.triage,
    db: deps.state as StateDb,
    repo,
  });
  const recoveryByRepo = new Map<string, Promise<void>>();
  const recoverOnce = (repo: string) => {
    const existing = recoveryByRepo.get(repo);
    if (existing) return existing;
    const recovery = coordinator.recover(backendDeps(repo)).then((receipt) => {
      if (receipt.status !== "committed") throw new Error(receipt.error ?? "triage recovery incomplete");
    });
    recoveryByRepo.set(repo, recovery);
    void recovery.catch(() => recoveryByRepo.delete(repo));
    return recovery;
  };

  return {
    async loadTriage(ref) {
      const resolved = resolve(ref);
      await recoverOnce(resolved.run.repo);
      return loaded(deps.state, resolved.run.id, resolved.finding.id);
    },
    async proposeReject(input) {
      const resolved = resolve(input.finding);
      await recoverOnce(resolved.run.repo);
      return coordinator.propose({
        ...input,
        finding: resolved.finding,
        repo: deps.triage.cwd,
        events: deps.state.listOutputEvents(resolved.run.id, { limit: 1_000 }),
        state: deps.state,
        ...(deps.triage.runner ? { runner: deps.triage.runner } : {}),
        ...(deps.triage.model ? { model: deps.triage.model } : {}),
      });
    },
    async applyTriage(input) {
      const resolved = resolve(input.finding);
      await recoverOnce(resolved.run.repo);
      const backendDepsForRun = backendDeps(resolved.run.repo);
      const result = await coordinator.apply(backendDepsForRun, {
        requestId: input.requestId ?? uuid(),
        sessionId,
        runId: resolved.run.id,
        findingId: resolved.finding.id,
        author,
        finding: resolved.finding,
        outcome: input.outcome,
        expectedRevision: input.expectedRevision,
        ...(input.outcome === "rejected" && input.proposal
          ? { reason: input.proposal.reason, learning: input.proposal.candidate }
          : {}),
      });
      return refreshed(deps.state, resolved.run.id, resolved.finding.id, result);
    },
    async undoLast(input) {
      const resolved = resolve(input.finding);
      await recoverOnce(resolved.run.repo);
      const backendDepsForRun = backendDeps(resolved.run.repo);
      const result = await coordinator.undo(backendDepsForRun, { sessionId });
      return refreshed(
        deps.state,
        result.runId ?? resolved.run.id,
        result.findingId ?? resolved.finding.id,
        result,
      );
    },
  };
}

async function proposeRecordedReject(input: ProposalInput): Promise<TriageLearningProposal> {
  const reason = input.reason.trim();
  if (!reason) throw new Error("rejection reason is required");
  if (!input.runner) throw new Error("rejection proposal unavailable: classifier runner is not configured");
  const selected = recordedFinding(input.events, input.finding, input.state, input.repo);
  if (!selected) throw new Error("rerun input unavailable");
  const reconstructed = selected.input
    ? { available: true as const, input: selected.input }
    : selected.manifest
      ? reconstructChunk(selected.manifest, input.repo)
      : { available: false as const, reason: "rerun input unavailable" };
  if (!reconstructed.available) throw new Error(reconstructed.reason);
  let prepared: Awaited<ReturnType<typeof materializeRecordedInput>> | undefined;
  try {
    prepared = await materializeRecordedInput(input.repo, reconstructed.input);
    const comment = {
      id: `tui:${input.finding.fingerprint ?? input.finding.id}`,
      author: "local",
      author_is_bot: false,
      body: rejectionContext(reason, input.finding, selected.rule_text),
      created_at: new Date().toISOString(),
      path: input.finding.file,
      original_line: input.finding.line,
      original_commit_id: prepared.head_sha,
    };
    const candidate = await extractLearningCandidate({
      thread: {
        id: comment.id,
        fingerprint: input.finding.fingerprint ?? input.finding.id,
        file: input.finding.file,
        line: input.finding.line,
        resolved: false,
        comments: [comment],
      },
      comments: [comment],
      cwd: prepared.cwd,
      runner: input.runner,
      model: input.model ?? "",
      excerpt: await sourceExcerpt(prepared.cwd, prepared.head_sha, input.finding),
      fallback: { kind: "preference", statement: reason },
    });
    return { reason, candidate: candidate ?? { kind: "preference", statement: reason } };
  } finally {
    await prepared?.cleanup();
  }
}

function rejectionContext(reason: string, finding: Finding, ruleText?: string): string {
  return [
    `Rejection reason: ${reason}`,
    "Finding context:",
    `Title: ${finding.title}`,
    `Body: ${finding.body}`,
    `Category: ${finding.source}/${finding.kind}`,
    `Location: ${finding.file}:${finding.line}`,
    ...(finding.rule_id ? [`Rule id: ${finding.rule_id}`] : []),
    ...(ruleText ? [`Matched rule: ${ruleText}`] : []),
  ].join("\n");
}

async function sourceExcerpt(cwd: string, sha: string, finding: Finding): Promise<OriginalRefExcerpt> {
  const unavailable = (status: "missing" | "error", note: string): OriginalRefExcerpt => ({
    status,
    sha,
    path: finding.file,
    original_line: finding.line,
    start_line: finding.line,
    end_line: finding.line,
    text: "",
    note,
  });
  if (!Number.isInteger(finding.line) || finding.line < 1)
    return unavailable("missing", "invalid finding line");
  try {
    const root = await realpath(cwd);
    const target = resolve(root, finding.file);
    const contained = relative(root, target);
    if (
      !contained ||
      contained === ".." ||
      contained.startsWith(`..${sep}`) ||
      resolve(root, contained) !== target
    )
      return unavailable("missing", "finding path is outside recorded worktree");
    if ((await lstat(target)).isSymbolicLink()) return unavailable("missing", "finding path is a symlink");
    const realTarget = await realpath(target);
    const realContained = relative(root, realTarget);
    if (realContained === ".." || realContained.startsWith(`..${sep}`))
      return unavailable("missing", "finding path escapes recorded worktree");
    const lines = (await readFile(realTarget, "utf8")).split(/\r?\n/);
    if (finding.line > lines.length) return unavailable("missing", "finding line is unavailable");
    const start_line = Math.max(1, finding.line - 2);
    const end_line = Math.min(lines.length, finding.line + 2);
    const text = lines.slice(start_line - 1, end_line).join("\n");
    return text
      ? { status: "ok", sha, path: finding.file, original_line: finding.line, start_line, end_line, text }
      : unavailable("missing", "source excerpt is empty");
  } catch (error) {
    return unavailable(
      (error as { code?: string }).code === "ENOENT" ? "missing" : "error",
      error instanceof Error ? error.message : "source excerpt failed",
    );
  }
}

function recordedFinding(
  events: StoredEvent[],
  finding: Finding,
  state: Pick<TriageState, "getRunInput">,
  cwd: string,
): { rule_text?: string; manifest?: ChunkRerunManifest; input?: ReviewChunk } | undefined {
  const event = events.find(
    (item) =>
      item.event.type === "finding.added" &&
      (item.event.finding.id === finding.id || item.event.finding.fingerprint === finding.fingerprint),
  )?.event;
  const started = events.find((item) => item.event.type === "run.started")?.event;
  if (event?.type !== "finding.added" || !started || started.type !== "run.started") return undefined;
  const manifests = started.rerun?.chunks ?? [];
  const legacy = manifests.filter(
    (manifest): manifest is ChunkRerunManifest =>
      !!(
        isManifest(manifest) &&
        event.chunk_id &&
        event.manifest_digest &&
        manifest.chunk.id === event.chunk_id &&
        manifest.source.digest === event.manifest_digest
      ),
  );
  if (legacy.length === 1 && legacy[0])
    return { ...(event.rule_text ? { rule_text: event.rule_text } : {}), manifest: legacy[0] };
  const refs = manifests.filter(
    (manifest): manifest is ChunkRerunManifestV3 =>
      isManifestV3(manifest) &&
      manifest.chunk_id === event.chunk_id &&
      manifest.digest === event.manifest_digest,
  );
  const [ref] = refs;
  if (refs.length !== 1 || !ref) return undefined;
  try {
    const payload = state.getRunInput(started.run_id, started.repo, ref.input_ref);
    const resolved = reconstructRecordedChunk(payload ?? undefined, ref, cwd);
    return resolved.available
      ? { ...(event.rule_text ? { rule_text: event.rule_text } : {}), input: resolved.input }
      : undefined;
  } catch {
    return undefined;
  }
}

function isManifest(value: unknown): value is ChunkRerunManifest {
  return !!value && typeof value === "object" && (value as { version?: unknown }).version === 2;
}

function isManifestV3(value: unknown): value is ChunkRerunManifestV3 {
  return !!value && typeof value === "object" && (value as { version?: unknown }).version === 3;
}

function resolveFinding(
  state: TriageState,
  ref: TriageFindingRef,
): { run: NonNullable<ReturnType<TriageState["getRun"]>>; finding: Finding } {
  for (const event of state.listOutputEvents(ref.runId, { limit: 1_000 })) {
    if (event.event.type !== "finding.added") continue;
    if (event.event.finding.id === ref.id || event.event.finding.fingerprint === ref.id) {
      const run = state.getRun(event.event.run_id);
      if (!run) throw new Error("run not found");
      return { run, finding: event.event.finding };
    }
  }
  throw new Error("finding not found for run");
}

function loaded(state: TriageState, runId: string, findingId: string): LoadedTriage {
  const finding = state.getTuiFinding({ runId, findingId });
  if (!finding) throw new Error("finding state not found");
  return {
    finding: { runId, id: findingId },
    outcome:
      finding.outcome === "accepted" || finding.outcome === "rejected" || finding.outcome === "question"
        ? finding.outcome
        : "open",
    revision: finding.outcome_revision,
  };
}

function refreshed(
  state: TriageState,
  runId: string,
  findingId: string,
  value: TuiActionReceipt,
): TriageReceipt {
  if (value.status !== "committed" && value.status !== "pending") return receipt(value);
  try {
    return { ...receipt(value), refreshedRevision: loaded(state, runId, findingId).revision };
  } catch (error) {
    return {
      ...receipt(value),
      status: "failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function receipt(value: TuiActionReceipt): TriageReceipt {
  const affected =
    value.runId && value.findingId
      ? {
          runId: value.runId,
          findingId: value.findingId,
          ...(value.repo ? { repo: value.repo } : {}),
          ...(value.pr === undefined ? {} : { pr: value.pr }),
          ...(value.fingerprint ? { fingerprint: value.fingerprint } : {}),
          ...(value.status === "committed" &&
          (value.outcome === null ||
            value.outcome === undefined ||
            value.outcome === "open" ||
            value.outcome === "accepted" ||
            value.outcome === "rejected" ||
            value.outcome === "question")
            ? {
                restoredOutcome:
                  value.outcome === null || value.outcome === undefined ? "open" : value.outcome,
              }
            : {}),
        }
      : undefined;
  return {
    status: value.status,
    ...(value.actionId ? { actionId: value.actionId } : {}),
    ...(value.revision === undefined ? {} : { refreshedRevision: value.revision }),
    ...(value.error ? { message: value.error } : {}),
    ...(affected ? { affected } : {}),
  };
}
