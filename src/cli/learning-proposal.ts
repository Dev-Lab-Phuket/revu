import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { z } from "zod";
import type { Config } from "../config.ts";
import { applyTriage, recoverTriage } from "../feedback/triage.ts";
import { FileMemoryProvider } from "../memory/file.ts";
import { canonicalJson } from "../stages/decision-state.ts";
import { StateDb } from "../state/db.ts";
import { resolveLearningContext } from "./learning-context.ts";

export const MAX_PROPOSAL_BYTES = 64 * 1024;
const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      (value) =>
        !Array.from(value).some((char) => {
          const code = char.codePointAt(0) ?? 0;
          return (
            (code < 32 && code !== 9 && code !== 10) || code === 127 || (code >= 0xd800 && code <= 0xdfff)
          );
        }),
      "unsafe text",
    );
const statement = text(300)
  .transform((value) => value.replace(/\s+/g, " "))
  .refine(
    (value) => !value.includes("<!--") && !value.includes("-->") && !value.includes("```"),
    "unsafe statement",
  );
// Paths and saved IDs are literal identities, not whitespace-normalized prose.
const literal = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(
      (value) =>
        !Array.from(value).some((char) => {
          const code = char.codePointAt(0) ?? 0;
          return code < 32 || code === 127 || (code >= 0xd800 && code <= 0xdfff);
        }),
      "unsafe literal identity",
    );
const id = literal(200);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const proposalSchema = z
  .object({
    version: z.literal(1),
    status: z.literal("proposed"),
    repo: literal(4096),
    repoKey: id,
    runId: id,
    findingId: id,
    finding: z.unknown(),
    fingerprint: id,
    expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    reason: text(2000),
    evidence: text(8000),
    candidate: z
      .object({ kind: z.literal("preference"), scope: z.literal("file"), pattern: literal(200), statement })
      .strict(),
    digest,
  })
  .strict();
export type LearningProposal = z.infer<typeof proposalSchema>;

function proposalDigest(value: Omit<LearningProposal, "digest">): string {
  return createHash("sha256").update("revu-local-learning-v1\0").update(canonicalJson(value)).digest("hex");
}

/** Reject unsupported metacharacters rather than turn a literal file into a wider glob. */
export function exactLearningPattern(file: string): string {
  if (
    !file ||
    file.length > 200 ||
    file.startsWith("/") ||
    file.startsWith("~") ||
    /[\\*?\[\]{}()!+@|"$^]/u.test(file) ||
    Array.from(file).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
    file.split("/").some((part) => !part || part === "." || part === "..") ||
    /^[A-Za-z]:/.test(file)
  )
    throw new Error("finding path cannot be represented as a safe literal learning pattern");
  return file;
}

export function parseLearningProposal(value: unknown): LearningProposal {
  if (Buffer.byteLength(canonicalJson(value)) > MAX_PROPOSAL_BYTES) throw new Error("proposal too large");
  const parsed = proposalSchema.parse(value);
  const { digest: supplied, ...content } = parsed;
  if (proposalDigest(content) !== supplied) throw new Error("proposal digest mismatch");
  return parsed;
}

export async function readLearningProposal(file: string): Promise<LearningProposal> {
  return parseLearningProposal(await readProposalJson(file));
}

export async function readProposalJson(file: string): Promise<unknown> {
  // No stdin: bounded regular, no-follow files only, so pipes/devices cannot hang the command.
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_PROPOSAL_BYTES)
      throw new Error("proposal must be a bounded regular file");
    const buffer = Buffer.alloc(MAX_PROPOSAL_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > MAX_PROPOSAL_BYTES) throw new Error("proposal too large");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)));
  } finally {
    await handle.close();
  }
}

export async function proposeLocalLearning(input: {
  config: Config;
  repo: string;
  runId: string;
  findingId: string;
  reason: string;
  evidence: string;
  statement: string;
  state?: StateDb;
}): Promise<LearningProposal> {
  const context = await resolveLearningContext({
    config: input.config,
    cwd: input.repo,
    gitRootPatterns: true,
  });
  const db = input.state ?? (await StateDb.openReadOnly());
  try {
    const saved = db.readLocalFinding({
      runId: input.runId,
      findingId: input.findingId,
      repo: context.repoKey,
    });
    if (saved.state.outcome === "question" || saved.finding.verdict === "unsure")
      throw new Error("unresolved dispute is not a verified false positive");
    const content = {
      version: 1 as const,
      status: "proposed" as const,
      repo: context.repoPath,
      repoKey: context.repoKey,
      runId: input.runId,
      findingId: input.findingId,
      finding: saved.finding,
      fingerprint: saved.state.fingerprint,
      expectedRevision: saved.state.outcome_revision,
      reason: text(2000).parse(input.reason),
      evidence: text(8000).parse(input.evidence),
      candidate: {
        kind: "preference" as const,
        scope: "file" as const,
        pattern: exactLearningPattern(saved.finding.file),
        statement: statement.parse(input.statement),
      },
    };
    return parseLearningProposal({ ...content, digest: proposalDigest(content) });
  } finally {
    if (!input.state) db.close();
  }
}

export async function applyLocalLearning(input: {
  config: Config;
  repo: string;
  proposal: unknown;
  confirm: string;
  state?: StateDb;
}) {
  const proposal = parseLearningProposal(input.proposal);
  if (input.confirm !== proposal.digest) throw new Error("--confirm must equal the exact proposal digest");
  const context = await resolveLearningContext({
    config: input.config,
    cwd: input.repo,
    gitRootPatterns: true,
  });
  if (proposal.repo !== context.repoPath || proposal.repoKey !== context.repoKey)
    throw new Error("proposal repository mismatch");
  const db = input.state ?? (await StateDb.open());
  try {
    const saved = db.readLocalFinding({
      runId: proposal.runId,
      findingId: proposal.findingId,
      repo: context.repoKey,
    });
    if (
      canonicalJson(saved.finding) !== canonicalJson(proposal.finding) ||
      saved.state.fingerprint !== proposal.fingerprint ||
      proposal.candidate.pattern !== exactLearningPattern(saved.finding.file)
    )
      throw new Error("saved finding identity mismatch");
    const requestId = `cli:${proposal.digest}`;
    const prior = db.readTriageRequest(requestId);
    if (!prior && (saved.state.outcome === "question" || saved.finding.verdict === "unsure"))
      throw new Error("unresolved dispute is not a verified false positive");
    // Fixed local provider: never construct configured Hindsight, VCS or a Runner.
    const deps = {
      db,
      learnings: context.store,
      memory: new FileMemoryProvider(context.store, db),
      repo: context.repoKey,
      cwd: context.repoPath,
    };
    if (prior) await recoverTriage(deps, { requestId });
    const receipt = await applyTriage(deps, {
      requestId,
      sessionId: requestId,
      runId: proposal.runId,
      findingId: proposal.findingId,
      expectedRevision: proposal.expectedRevision,
      author: "local",
      finding: saved.finding,
      outcome: "rejected",
      reason: proposal.reason,
      evidence: proposal.evidence,
      learning: proposal.candidate,
      origin: "cli",
      retention: "local-only",
    });
    const phase = db.readTriageRequest(requestId)?.phase;
    return {
      version: 1,
      ...receipt,
      digest: proposal.digest,
      replay: !!prior,
      phase,
      retention: "local-only",
      exitCode: receipt.status === "committed" ? 0 : 1,
    };
  } finally {
    if (!input.state) db.close();
  }
}

// Shared validation primitives; the existing proposal schema and digest remain frozen.
export { literal as proposalLiteral, statement as proposalStatement, text as proposalText };
