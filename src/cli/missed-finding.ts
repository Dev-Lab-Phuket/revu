import { createHash } from "node:crypto";
import { z } from "zod";
import type { Config } from "../config.ts";
import { reconstructChunk, rerunManifestV3Digest } from "../input/chunk.ts";
import { validateOutputEvent } from "../output/protocol.ts";
import { redact } from "../runner/transport.ts";
import { canonicalJson } from "../stages/decision-state.ts";
import { StateDb } from "../state/db.ts";
import { resolveLearningContext } from "./learning-context.ts";
import {
  MAX_PROPOSAL_BYTES,
  exactLearningPattern,
  proposalLiteral as literal,
  readProposalJson,
  proposalStatement as statement,
  proposalText as text,
} from "./learning-proposal.ts";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const identity = literal(200);
const line = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const locationSchema = z.object({ file: literal(200), line, end_line: line.optional() }).strict();
const savedSchema = z
  .object({
    mode: z.enum(["pr", "branch", "commit"]),
    pr: z.number().int().positive().nullable(),
    head_sha: sha,
    status: literal(40),
  })
  .strict();
const diagnosisSchema = z
  .object({
    indicator: z.enum([
      "out-of-scope",
      "incomplete-run",
      "task-failure",
      "mentioned-in-output-not-final",
      "no-recorded-candidate",
      "unknown",
    ]),
    in_recorded_scope: z.enum(["yes", "no", "unknown"]),
    cost_complete: z.boolean(),
    matching_task_failures: z.number().int().nonnegative().nullable(),
    timed_out: z.number().int().nonnegative().nullable(),
    capped: z.number().int().nonnegative().nullable(),
    skipped: z.number().int().nonnegative().nullable(),
    retained_candidates: z.number().int().nonnegative().nullable(),
    output_mentions_path: z.boolean().nullable(),
    limitations: text(2000),
  })
  .strict();
const schema = z
  .object({
    version: z.literal(1),
    status: z.literal("proposed"),
    type: z.literal("missed-finding"),
    repo: literal(4096),
    repoKey: identity,
    runId: identity,
    run: savedSchema,
    external: z
      .object({ source: z.enum(["coderabbit", "human", "other"]), ref: text(2000), title: text(500) })
      .strict(),
    location: locationSchema,
    snapshot: z.object({ blob_oid: sha, excerpt: z.string().max(12000) }).strict(),
    reason: text(2000),
    evidence: text(8000),
    operator_hypothesis: z.enum(["context", "reviewer", "verifier", "filter", "unknown"]).optional(),
    distinct_from: z
      .array(
        z
          .object({
            id: identity,
            fingerprint: identity.nullable(),
            emitted: locationSchema.nullable(),
            posted: z
              .object({
                file: literal(200),
                line,
                current_path: literal(200).nullable(),
                current_line: line.nullable(),
                outcome: z
                  .enum(["open", "accepted", "fixed", "rejected", "instruction", "question"])
                  .nullable(),
              })
              .strict()
              .nullable(),
          })
          .strict(),
      )
      .max(1000),
    diagnosis: diagnosisSchema,
    candidate: z
      .object({ kind: z.literal("rule"), scope: z.literal("file"), pattern: literal(200), statement })
      .strict()
      .optional(),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type MissProposal = z.infer<typeof schema>;
export function missDigest(content: Omit<MissProposal, "digest">): string {
  return createHash("sha256").update("revu-missed-finding-v1\0").update(canonicalJson(content)).digest("hex");
}
export function serializeMissRecord(
  proposal: MissProposal,
  learning_id: string | null,
  applied_at: string,
): string {
  const serialized = `${JSON.stringify({ version: 1, proposal, learning_id, applied_at })}\n`;
  if (Buffer.byteLength(serialized) > MAX_PROPOSAL_BYTES) throw new Error("miss record too large");
  return serialized;
}
export function serializeMissReservation(proposal: MissProposal, reserved_at: string): string {
  const serialized = `${JSON.stringify({ version: 1, status: "pending", proposal, reserved_at }, null, 2)}\n`;
  if (Buffer.byteLength(serialized) > MAX_PROPOSAL_BYTES) throw new Error("miss reservation too large");
  return serialized;
}
export function parseMissProposal(value: unknown, options: { reservation?: boolean } = {}): MissProposal {
  // Reserve exact UTF-8 bytes for caller formatting, committed record and pending reservation.
  if (Buffer.byteLength(`${JSON.stringify(value, null, 2)}\n`) > MAX_PROPOSAL_BYTES)
    throw new Error("proposal too large");
  const parsed = schema.parse(value);
  const { digest, ...content } = parsed;
  if (missDigest(content) !== digest) throw new Error("proposal digest mismatch");
  exactLearningPattern(parsed.location.file);
  if ((parsed.location.end_line ?? parsed.location.line) < parsed.location.line)
    throw new Error("invalid line range");
  if (parsed.candidate && parsed.candidate.pattern !== parsed.location.file)
    throw new Error("candidate path mismatch");
  serializeMissRecord(parsed, parsed.candidate ? "L-9999" : null, "2000-01-01T00:00:00.000Z");
  if (options.reservation !== false) serializeMissReservation(parsed, "2000-01-01T00:00:00.000Z");
  return parsed;
}
export async function readMissProposal(path: string) {
  return parseMissProposal(await readProposalJson(path));
}

// Fixed read-only argv; caller input is never a flag or revision expression.
async function git(repo: string, args: string[], max: number): Promise<Buffer> {
  const child = Bun.spawn(["git", "--no-pager", "--no-replace-objects", "-C", repo, ...args], {
    stdout: "pipe",
    stderr: "ignore",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_LAZY_FETCH: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  const reader = child.stdout.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  const timer = setTimeout(() => child.kill(), 5000);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        child.kill();
        throw new Error("snapshot exceeds bounded read");
      }
      parts.push(value);
    }
    if ((await child.exited) !== 0) throw new Error("snapshot unavailable");
    return Buffer.concat(parts);
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}
async function snapshot(repo: string, commit: string, location: MissProposal["location"]) {
  sha.parse(commit);
  exactLearningPattern(location.file);
  const entry = (
    await git(repo, ["ls-tree", "-z", commit, "--", `:(literal)${location.file}`], 4096)
  ).toString();
  const match = /^(100644|100755) blob ([a-f0-9]{40})\t([^\0]+)\0$/.exec(entry);
  if (!match || match[3] !== location.file) throw new Error("snapshot path is not a regular blob");
  const oid = match[2] as string;
  const size = Number((await git(repo, ["cat-file", "-s", oid], 100)).toString().trim());
  if (!Number.isSafeInteger(size) || size > 1024 * 1024) throw new Error("snapshot exceeds bounded read");
  const source = new TextDecoder("utf-8", { fatal: true }).decode(
    await git(repo, ["cat-file", "blob", oid], 1024 * 1024),
  );
  if (source.includes("\0")) throw new Error("binary snapshot refused");
  const lines = source.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const end = location.end_line ?? location.line;
  if (end < location.line || end > lines.length) throw new Error("snapshot line range invalid");
  const before = lines.slice(Math.max(0, location.line - 4), location.line - 1).join("\n");
  const target = redact(lines.slice(location.line - 1, end).join("\n"), undefined);
  const after = lines.slice(end, Math.min(lines.length, end + 3)).join("\n");
  let excerpt = redact(
    lines.slice(Math.max(0, location.line - 4), Math.min(lines.length, end + 3)).join("\n"),
    undefined,
  );
  if (excerpt.length > 12000) {
    const label = `[Reported lines ${location.line}-${end}]\n`;
    const marker = "\n[Reported range truncated]";
    const budget = 12000 - label.length;
    if (target.length > budget) excerpt = label + target.slice(0, budget - marker.length) + marker;
    else {
      const context = redact(`\n[Surrounding context]\n${before}\n${after}`, undefined);
      excerpt = label + target + context.slice(0, budget - target.length);
    }
  }
  return { blob_oid: oid, excerpt };
}

type Facts = {
  run: MissProposal["run"];
  snapshot: MissProposal["snapshot"];
  distinct_from: MissProposal["distinct_from"];
  diagnosis: MissProposal["diagnosis"];
};
export async function missFacts(
  db: StateDb,
  repo: string,
  repoKey: string,
  runId: string,
  commit: string,
  location: MissProposal["location"],
): Promise<Facts> {
  identity.parse(runId);
  sha.parse(commit);
  locationSchema.parse(location);
  exactLearningPattern(location.file);
  const run = db.getRun(runId);
  if (!run || run.repo !== repoKey) throw new Error("saved run repository mismatch or unavailable");
  if (!["pr", "branch", "commit"].includes(run.mode))
    throw new Error("misses require an immutable PR, branch or commit run");
  if (run.status === "running") throw new Error("running runs cannot accept missed findings");
  const events: ReturnType<StateDb["listOutputEvents"]> = [];
  let after = 0;
  for (;;) {
    const page = db.listOutputEvents(runId, { after, limit: 1000 });
    if (!page.length) break;
    if (events.length + page.length > 10000) throw new Error("saved events capped");
    events.push(...page);
    const last = page.at(-1);
    if (!last) throw new Error("invalid event page");
    after = last.sequence;
  }
  if (!events.length) throw new Error("saved events unavailable");
  for (const row of events) validateOutputEvent(row.event);
  const starts = events.flatMap(({ event }) => (event.type === "run.started" ? [event] : []));
  if (starts.length !== 1 || starts[0]?.head_sha !== commit) throw new Error("saved immutable head mismatch");
  const start = starts[0];
  // Historical local rows grouped commits under branch; new rows retain the event mode.
  const mode = start.mode;
  if (
    start.repo !== repoKey ||
    !["pr", "branch", "commit"].includes(mode) ||
    (mode !== run.mode && !(mode === "commit" && run.mode === "branch"))
  )
    throw new Error("saved run identity mismatch");
  // Incremental events omit already-posted findings; no immutable complete comparison is saved.
  if (mode === "pr" && start.scope !== "full")
    throw new Error("incomplete incremental PR comparison; use a saved full PR run");
  // A finished DB row precedes event emission; it does not prove persistence completed.
  const terminals = events.flatMap(({ event }) =>
    event.type === "run.completed" || event.type === "run.failed" ? [event] : [],
  );
  const terminal = terminals[0];
  const emitted = events.flatMap(({ event }) => (event.type === "finding.added" ? [event.finding] : []));
  if (
    events.some(({ event }) => event.run_id !== runId) ||
    events[0]?.event !== start ||
    terminals.length !== 1 ||
    !terminal ||
    events.at(-1)?.event !== terminal ||
    terminal.type !== "run.completed" ||
    (terminal.status ?? "completed") !== run.status ||
    !["completed", "partial"].includes(run.status) ||
    !Number.isSafeInteger(run.findings_n) ||
    run.findings_n < 0 ||
    terminal.stats.findings_n !== run.findings_n ||
    emitted.length !== run.findings_n
  )
    throw new Error("incomplete saved final finding inventory; matching terminal run/count required");
  // Counts establish coverage only with complete, unique saved identities, not defect semantics.
  const ids = new Set<string>();
  const byFingerprint = new Map<string, (typeof emitted)[number]>();
  for (const finding of emitted) {
    identity.parse(finding.id);
    const fingerprint = identity.parse(finding.fingerprint);
    locationSchema.parse({ file: finding.file, line: finding.line, end_line: finding.end_line });
    if ((finding.end_line ?? finding.line) < finding.line) throw new Error("invalid saved finding range");
    if (ids.has(finding.id) || byFingerprint.has(fingerprint))
      throw new Error("ambiguous saved finding identities");
    ids.add(finding.id);
    byFingerprint.set(fingerprint, finding);
  }
  const overlaps: MissProposal["distinct_from"] = emitted.flatMap((f) =>
    f.file === location.file &&
    f.line <= (location.end_line ?? location.line) + 3 &&
    (f.end_line ?? f.line) >= location.line - 3
      ? [
          {
            id: f.id,
            fingerprint: f.fingerprint ?? null,
            emitted: {
              file: f.file,
              line: f.line,
              ...(f.end_line !== undefined ? { end_line: f.end_line } : {}),
            },
            posted: null,
          },
        ]
      : [],
  );
  if (run.mode === "pr" && run.pr !== null) {
    for (const { fingerprint, ...posted } of db.listPostedFindingOverlaps({
      repo: repoKey,
      pr: run.pr,
      file: location.file,
      line: location.line,
      ...(location.end_line !== undefined ? { end_line: location.end_line } : {}),
    })) {
      const existing = overlaps.find((f) => f.fingerprint === fingerprint);
      if (existing) existing.posted = posted;
      else {
        const event = byFingerprint.get(fingerprint);
        overlaps.push({
          id: event?.id ?? fingerprint,
          fingerprint,
          posted,
          emitted: event
            ? {
                file: event.file,
                line: event.line,
                ...(event.end_line !== undefined ? { end_line: event.end_line } : {}),
              }
            : null,
        });
      }
    }
  }
  overlaps.sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
  if (new Set(overlaps.map((f) => f.id)).size !== overlaps.length)
    throw new Error("ambiguous saved findings");
  let membership: "yes" | "no" | "unknown" = "unknown";
  const chunks = new Set<string>();
  const recordedChunks = new Set<string>();
  let complete = !!start.rerun?.chunks.length;
  let hasRecordedDiff = false;
  let inDiff = false;
  const inputs = new Map<string, ReturnType<StateDb["getRunInput"]>>();
  for (const ref of start.rerun?.chunks ?? []) {
    try {
      if ("unavailable" in ref) {
        complete = false;
        continue;
      }
      let chunk:
        | { chunk: { id: string; files: string[] }; source: { hunks: import("../types.ts").DiffHunk[] } }
        | undefined;
      if (ref.version === 3) {
        if (rerunManifestV3Digest(ref.input_ref, ref.chunk_id) !== ref.digest)
          throw new Error("bad reference");
        if (!inputs.has(ref.input_ref))
          inputs.set(ref.input_ref, db.getRunInput(runId, repoKey, ref.input_ref));
        chunk = inputs.get(ref.input_ref)?.chunks.find((c) => c.chunk.id === ref.chunk_id);
      } else if (ref.version === 2 && reconstructChunk(ref, repo).available) chunk = ref;
      if (!chunk) {
        complete = false;
        continue;
      }
      recordedChunks.add(chunk.chunk.id);
      if (chunk.chunk.files.includes(location.file)) chunks.add(chunk.chunk.id);
      hasRecordedDiff = true;
      if (
        chunk.source.hunks.some(
          (h) =>
            h.file === location.file &&
            location.line >= h.new_start &&
            (location.end_line ?? location.line) < h.new_start + h.new_lines,
        )
      )
        inDiff = true;
    } catch {
      complete = false;
    }
  }
  if (hasRecordedDiff && complete && chunks.size && !inDiff)
    throw new Error("location is not in the recorded new-side diff");
  if (chunks.size) membership = "yes";
  else if (complete) membership = "no";
  // instance_stats_json is a bounded prefix, not a task inventory. Modern review
  // completion events carry semantic identity and a complete progress sequence.
  const tasks = events.flatMap(({ event }) =>
    event.type === "task.completed" && event.reviewer !== "verifier" ? [event] : [],
  );
  const inventoryComplete =
    complete &&
    run.tasks_total > 0 &&
    tasks.length === run.tasks_total &&
    new Set(tasks.map((task) => task.task_id)).size === tasks.length &&
    new Set(tasks.map((task) => task.completed)).size === tasks.length &&
    tasks.every(
      (task) =>
        task.run_id === runId &&
        typeof task.task_id === "string" &&
        task.task_id.length > 0 &&
        typeof task.chunk_id === "string" &&
        recordedChunks.has(task.chunk_id) &&
        ["ordinary", "body", "file-level"].includes(task.kind ?? "") &&
        Number.isSafeInteger(task.completed) &&
        task.total === run.tasks_total &&
        task.completed >= 1 &&
        task.completed <= run.tasks_total,
    );
  const matching = tasks.filter((task) => task.chunk_id && chunks.has(task.chunk_id));
  const knownTasks = membership === "yes" && inventoryComplete && matching.length > 0;
  const failures = matching.filter((task) => task.failed === true).length;
  let retainedCandidates: number | null = null;
  let outputMentions: boolean | null = null;
  try {
    const rows = db.listReviewerOutputs(runId);
    const selected = rows.filter((row) => matching.some((task) => task.task_id === row.task_id));
    if (knownTasks && rows.length <= 1000 && selected.length === matching.length) {
      if (selected.every((row) => !row.truncated && row.candidate_count !== null))
        retainedCandidates = selected.reduce((n, row) => n + (row.candidate_count ?? 0), 0);
      if (selected.every((row) => !row.truncated))
        outputMentions = selected.some((row) => row.text.includes(location.file));
    }
  } catch {
    /* Missing/corrupt/expired outputs remain unknown. */
  }
  const diagnosis: MissProposal["diagnosis"] = {
    indicator:
      membership === "no"
        ? "out-of-scope"
        : run.status !== "completed"
          ? "incomplete-run"
          : knownTasks && failures
            ? "task-failure"
            : outputMentions === true
              ? "mentioned-in-output-not-final"
              : retainedCandidates === 0
                ? "no-recorded-candidate"
                : "unknown",
    in_recorded_scope: membership,
    cost_complete: run.cost_complete === 1,
    matching_task_failures: knownTasks ? failures : null,
    // Modern producers emit true-or-absent flags; absence means false only
    // after the identity-bearing task inventory has been proven complete.
    timed_out: knownTasks ? matching.filter((t) => t.timed_out === true).length : null,
    capped: knownTasks ? matching.filter((t) => t.finalized_after_cap === true).length : null,
    skipped: null,
    retained_candidates: retainedCandidates,
    output_mentions_path: outputMentions,
    limitations:
      "Recorded observations only, not causal diagnosis or equivalence proof. Operator asserts distinctness using supplied evidence. Out-of-scope means absent from retained chunks, not proof of absence from the original unfiltered diff. Missing, corrupt, capped or expired metadata is unknown. Per-chunk skipped counts are unavailable. Candidate counts cover matching retained tasks, not candidate equivalence; a path mention proves neither coverage nor a missed final finding. External source text is an operator assertion, never trusted bot instructions.",
  };
  return {
    run: savedSchema.parse({ mode, pr: run.pr, head_sha: commit, status: run.status }),
    snapshot: await snapshot(repo, commit, location),
    distinct_from: overlaps,
    diagnosis,
  };
}
export async function proposeMiss(input: {
  config: Config;
  repo: string;
  runId: string;
  file: string;
  line: number;
  endLine?: number;
  commit: string;
  source: string;
  externalRef: string;
  title: string;
  reason: string;
  evidence: string;
  statement?: string;
  stage?: string;
  distinct?: string[];
  state?: StateDb;
}): Promise<MissProposal> {
  const context = await resolveLearningContext({
    config: input.config,
    cwd: input.repo,
    gitRootPatterns: true,
  });
  const location = locationSchema.parse({
    file: input.file,
    line: input.line,
    ...(input.endLine !== undefined ? { end_line: input.endLine } : {}),
  });
  const db = input.state ?? (await StateDb.openReadOnly());
  try {
    const facts = await missFacts(db, context.repoPath, context.repoKey, input.runId, input.commit, location);
    const ids = input.distinct ?? [];
    if (
      new Set(ids).size !== ids.length ||
      canonicalJson([...ids].sort()) !== canonicalJson(facts.distinct_from.map((f) => f.id).sort())
    )
      throw new Error("--distinct must equal the exact overlapping saved finding ID set");
    const content = {
      version: 1 as const,
      status: "proposed" as const,
      type: "missed-finding" as const,
      repo: context.repoPath,
      repoKey: context.repoKey,
      runId: input.runId,
      ...facts,
      location,
      external: { source: input.source, ref: input.externalRef, title: input.title },
      reason: input.reason,
      evidence: input.evidence,
      ...(input.stage !== undefined ? { operator_hypothesis: input.stage } : {}),
      ...(input.statement !== undefined
        ? {
            candidate: {
              kind: "rule",
              scope: "file",
              pattern: exactLearningPattern(input.file),
              statement: input.statement,
            },
          }
        : {}),
    };
    const parsed = schema.parse({ ...content, digest: "0".repeat(64) });
    const { digest: _digest, ...normalized } = parsed;
    return parseMissProposal({ ...normalized, digest: missDigest(normalized) });
  } finally {
    if (!input.state) db.close();
  }
}
