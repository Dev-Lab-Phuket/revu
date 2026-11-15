import { randomUUID } from "node:crypto";
import {
  type ChunkRerunManifest,
  type ChunkRerunManifestV3,
  type ReviewChunk,
  reconstructChunk,
  reconstructRecordedChunk,
  snapshot,
} from "../input/chunk.ts";
import { type PreparedReviewInput, materializeRecordedInput } from "../input/git.ts";
import type { OutputEvent } from "../output/protocol.ts";
import type { StateDb } from "../state/db.ts";
import type { TriageReceipt, TuiRerunCallbacks } from "../tui/actions.ts";

const MAX_EVENTS = 10_000;
const PAGE_SIZE = 1_000;

type StoredEvent = ReturnType<StateDb["listOutputEvents"]>[number];
type RerunStarted = Extract<OutputEvent, { type: "run.started" }>;
type TerminalEvent = Extract<OutputEvent, { type: "run.completed" | "run.failed" }>;

export interface DeepRerunRequest {
  runId: string;
  sourceRunId: string;
  manifest: ChunkRerunManifest | ChunkRerunManifestV3;
  input: ReviewChunk;
  preparedInput: PreparedReviewInput;
  profile: "deep";
  post: false;
  dryRun: true;
  bypassMaxPlannedRuns: false;
  bypassMaxCost: false;
  bypassSize: false;
  signal: AbortSignal;
}

export interface DeepRerunOptions {
  state: Pick<StateDb, "listOutputEvents"> & Partial<Pick<StateDb, "getRunInput">>;
  cwd: string;
  review: (input: DeepRerunRequest) => Promise<{ exitCode: number } | undefined>;
  materialize?: (repo: string, input: ReviewChunk, signal?: AbortSignal) => Promise<PreparedReviewInput>;
  signal?: AbortSignal;
  uuid?: () => string;
}

export function createTuiRerunCallbacks(options: DeepRerunOptions): TuiRerunCallbacks {
  return { rerunChunk: ({ runId, id, signal }) => rerunChunk(options, { runId, findingId: id }, signal) };
}

export async function rerunChunk(
  options: DeepRerunOptions,
  target: { runId: string; findingId?: string; chunkId?: string },
  signal: AbortSignal | undefined = options.signal,
): Promise<TriageReceipt> {
  const selected = rerunManifest(options.state, target);
  if (!selected) return { status: "failed", message: "rerun input unavailable" };
  const reconstructed =
    selected.manifest.version === 3
      ? reconstructRecordedChunk(selected.input ?? undefined, selected.manifest, options.cwd)
      : reconstructChunk(selected.manifest, options.cwd);
  if (!reconstructed.available) return { status: "failed", message: reconstructed.reason };
  let prepared: PreparedReviewInput | undefined;
  let receipt: TriageReceipt;
  if (signal?.aborted) return { status: "aborted", message: "rerun aborted" };
  try {
    prepared = await (options.materialize ?? materializeRecordedInput)(
      options.cwd,
      reconstructed.input,
      signal,
    );
    if (signal?.aborted) throw signal.reason ?? new Error("rerun aborted");
    const result = await options.review({
      runId: (options.uuid ?? randomUUID)(),
      sourceRunId: target.runId,
      manifest: selected.manifest,
      input: { ...reconstructed.input, cwd: prepared.cwd },
      preparedInput: prepared,
      profile: "deep",
      post: false,
      dryRun: true,
      bypassMaxPlannedRuns: false,
      bypassMaxCost: false,
      bypassSize: false,
      signal: signal ?? new AbortController().signal,
    });
    if (signal?.aborted) throw signal.reason ?? new Error("rerun aborted");
    receipt =
      result?.exitCode === undefined || result.exitCode === 0
        ? { status: "committed" }
        : { status: "failed", message: `rerun refused (exit ${result.exitCode})` };
  } catch (error) {
    receipt = signal?.aborted
      ? { status: "aborted", message: "rerun aborted" }
      : { status: "failed", message: error instanceof Error ? error.message : String(error) };
  }
  try {
    await prepared?.cleanup();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: receipt.status === "committed" ? "failed" : receipt.status,
      message: [receipt.message, `cleanup failed: ${message.slice(0, 200)}`].filter(Boolean).join("; "),
    };
  }
  return receipt;
}

function rerunManifest(
  state: Pick<StateDb, "listOutputEvents"> & Partial<Pick<StateDb, "getRunInput">>,
  target: { runId: string; findingId?: string; chunkId?: string },
):
  | { manifest: ChunkRerunManifest | ChunkRerunManifestV3; input?: ReturnType<StateDb["getRunInput"]> }
  | undefined {
  const events = readEvents(state, target.runId);
  if (!events?.[0] || !isHonestHistory(events, target.runId)) return undefined;
  const started = events[0].event as RerunStarted;
  const finding = events.find(
    (item) =>
      item.event.type === "finding.added" && item.event.finding.id === (target.findingId ?? target.chunkId),
  )?.event;
  if (finding?.type !== "finding.added") return undefined;
  const manifests = started.rerun?.chunks as unknown[] | undefined;
  if (!Array.isArray(manifests)) return undefined;
  const matches = manifests
    .filter(isRerunManifest)
    .filter((manifest) =>
      finding.chunk_id && finding.manifest_digest
        ? manifest.chunk.id === finding.chunk_id && manifest.source.digest === finding.manifest_digest
        : manifest.chunk.files.includes(finding.finding.file),
    );
  const [legacy] = matches;
  if (matches.length === 1 && legacy) return { manifest: legacy };
  const refs = manifests.filter(
    (manifest): manifest is ChunkRerunManifestV3 =>
      isRerunManifestV3(manifest) &&
      manifest.chunk_id === finding.chunk_id &&
      manifest.digest === finding.manifest_digest,
  );
  const [ref] = refs;
  if (refs.length !== 1 || !ref || !started.repo || !state.getRunInput) return undefined;
  try {
    const input = state.getRunInput(target.runId, started.repo, ref.input_ref);
    return input ? { manifest: ref, input } : undefined;
  } catch {
    return undefined;
  }
}

function readEvents(state: Pick<StateDb, "listOutputEvents">, runId: string): StoredEvent[] | undefined {
  const events: StoredEvent[] = [];
  let after = 0;
  try {
    for (;;) {
      const page = state.listOutputEvents(runId, { after, limit: PAGE_SIZE });
      for (const item of page) {
        if (!item || item.sequence !== after + 1 || item.event?.run_id !== runId) return undefined;
        events.push(item);
        after = item.sequence;
        if (events.length > MAX_EVENTS) return undefined;
      }
      if (page.length < PAGE_SIZE) return events;
    }
  } catch {
    return undefined;
  }
}

function isHonestHistory(events: StoredEvent[], runId: string): boolean {
  const [first, ...rest] = events;
  if (first?.event.type !== "run.started" || first.event.run_id !== runId) return false;
  const terminal = rest.filter((item): item is StoredEvent & { event: TerminalEvent } =>
    isTerminal(item.event),
  );
  return terminal.length === 1 && events.at(-1) === terminal[0];
}

function isTerminal(event: OutputEvent): event is TerminalEvent {
  return event.type === "run.completed" || event.type === "run.failed";
}

function isRerunManifest(value: unknown): value is ChunkRerunManifest {
  if (!value || typeof value !== "object") return false;
  const manifest = value as Partial<ChunkRerunManifest>;
  return (
    manifest.version === 2 &&
    manifest.rerun?.profile === "deep" &&
    manifest.rerun.post === false &&
    typeof manifest.chunk?.id === "string" &&
    manifest.chunk.id.length > 0 &&
    Array.isArray(manifest.chunk.files) &&
    manifest.chunk.files.length > 0 &&
    new Set(manifest.chunk.files).size === manifest.chunk.files.length &&
    manifest.chunk.files.every(safePath) &&
    Array.isArray(manifest.chunk.other_files) &&
    manifest.chunk.other_files.every(
      (file) => safePath(file.path) && Number.isInteger(file.hunks) && file.hunks >= 0,
    ) &&
    !!manifest.source &&
    typeof manifest.source.repo === "string" &&
    ["pr", "branch", "commit", "staged", "changes"].includes(manifest.source.mode ?? "") &&
    typeof manifest.source.snapshot === "string" &&
    /^[a-f0-9]{64}$/.test(manifest.source.snapshot) &&
    typeof manifest.source.digest === "string" &&
    Array.isArray(manifest.source.changed_files) &&
    manifest.source.changed_files.every(safePath) &&
    Array.isArray(manifest.source.hunks) &&
    manifest.source.snapshot === snapshot(manifest.source)
  );
}

function isRerunManifestV3(value: unknown): value is ChunkRerunManifestV3 {
  if (!value || typeof value !== "object") return false;
  const manifest = value as Partial<ChunkRerunManifestV3>;
  return (
    manifest.version === 3 &&
    /^[a-f0-9]{64}$/.test(manifest.input_ref ?? "") &&
    typeof manifest.chunk_id === "string" &&
    manifest.chunk_id.length > 0 &&
    /^[a-f0-9]{64}$/.test(manifest.digest ?? "")
  );
}

function safePath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.split("/").includes("..")
  );
}
