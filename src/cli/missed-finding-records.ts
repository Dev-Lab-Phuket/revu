import { lstat, mkdir, opendir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Config } from "../config.ts";
import {
  atomicWriteText,
  encodeRepoKey,
  readStrictLearningSnapshot,
  syncWrittenDirectory,
  withMutationLock,
} from "../memory/learnings.ts";
import { canonicalJson } from "../stages/decision-state.ts";
import { StateDb, defaultStatePath } from "../state/db.ts";
import { resolveLearningContext } from "./learning-context.ts";
import { MAX_PROPOSAL_BYTES, readProposalJson } from "./learning-proposal.ts";
import { type MissProposal, missFacts, parseMissProposal, serializeMissRecord } from "./missed-finding.ts";

const recordSchema = z
  .object({
    version: z.literal(1),
    proposal: z.unknown(),
    learning_id: z
      .string()
      .regex(/^L-\d{4}$/)
      .nullable(),
    applied_at: z.string().datetime(),
  })
  .strict();
const pendingSchema = z
  .object({
    version: z.literal(1),
    status: z.literal("pending"),
    proposal: z.unknown(),
    reserved_at: z.string().datetime(),
  })
  .strict();
function parseEntry(value: unknown) {
  if (value && typeof value === "object" && "status" in value) {
    const pending = pendingSchema.parse(value);
    return { ...pending, proposal: parseMissProposal(pending.proposal) };
  }
  return parseRecord(value);
}
function parseRecord(value: unknown) {
  const record = recordSchema.parse(value);
  const proposal = parseMissProposal(record.proposal);
  if ((record.learning_id !== null) !== (proposal.candidate !== undefined))
    throw new Error("miss record learning metadata mismatch");
  return { ...record, proposal };
}
// Only feature-owned directories reject links; host state parents may legitimately be symlinks.
async function safeDirectories(path: string, create: boolean): Promise<boolean> {
  for (const current of [dirname(path), path]) {
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!create) return false;
      await mkdir(current, { mode: 0o700 }).catch(async (error) => {
        if (error.code !== "EEXIST") throw error;
      });
      info = await lstat(current);
    }
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error("miss record directory must not contain symlinks");
  }
  return true;
}
async function directory(repoKey: string, statePath?: string) {
  const parent = await realpath(dirname(statePath ?? defaultStatePath()));
  return join(parent, "missed-findings", encodeRepoKey(repoKey));
}
async function existingRecord(path: string) {
  try {
    return parseEntry(await readProposalJson(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
// Shared strict scanner keeps apply capacity and listing acceptance identical.
async function scanRecords(dir: string, repoKey: string) {
  const records: ReturnType<typeof parseEntry>[] = [];
  const entries = await opendir(dir);
  let enumerated = 0;
  for await (const entry of entries) {
    if (++enumerated > 2000) throw new Error("miss record listing exceeds 2000 total entries");
    if (
      entry.isFile() &&
      /^\.[a-f0-9]{64}\.json\.\d+\.\d+\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.tmp$/.test(
        entry.name,
      )
    )
      continue;
    if (records.length >= 1000) throw new Error("miss record listing exceeds 1000 records");
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name))
      throw new Error("unexpected or unsafe miss record entry");
    const record = await existingRecord(join(dir, entry.name));
    if (!record || `${record.proposal.digest}.json` !== entry.name || record.proposal.repoKey !== repoKey)
      throw new Error("miss record binding mismatch");
    records.push(record);
  }
  return { records, enumerated };
}
export async function applyMiss(input: {
  config: Config;
  repo: string;
  proposal: unknown;
  confirm: string;
  state?: StateDb;
  statePath?: string;
}) {
  const proposal = parseMissProposal(input.proposal);
  if (input.confirm !== proposal.digest) throw new Error("--confirm must equal the exact proposal digest");
  const context = await resolveLearningContext({
    config: input.config,
    cwd: input.repo,
    gitRootPatterns: true,
  });
  if (context.repoKey !== proposal.repoKey || context.repoPath !== proposal.repo)
    throw new Error("proposal repository mismatch");
  // Injected databases require their explicit location, even when replay needs no live state.
  if (input.state && !input.statePath) throw new Error("injected state requires statePath");
  const appliedAt = new Date().toISOString();
  serializeMissRecord(proposal, proposal.candidate ? "L-9999" : null, appliedAt);
  const dir = await directory(context.repoKey, input.statePath);
  await safeDirectories(dir, true);
  // Every cooperating apply shares this lock, independent of its learning-store configuration.
  // The lock key is a sibling, never an entry in the strictly enumerated record directory.
  const lockKey = join(dirname(dir), `${encodeRepoKey(context.repoKey)}.records`);
  return withMutationLock(lockKey, async () => {
    const path = join(dir, `${proposal.digest}.json`);
    const prior = await existingRecord(path);
    if (prior && canonicalJson(prior.proposal) !== canonicalJson(proposal))
      throw new Error("miss record conflict");
    if (prior && !("status" in prior)) {
      await syncWrittenDirectory(dir);
      return result(proposal, path, prior.learning_id, true);
    }
    const { records, enumerated } = await scanRecords(dir, context.repoKey);
    if (!prior && records.length >= 1000)
      throw new Error("miss record capacity exceeds 1000 records; unreserved half-applies require capacity");
    // A new reservation needs its permanent entry plus one temporary entry for final publication.
    if (enumerated > (prior ? 1999 : 1998))
      throw new Error("miss record capacity exceeds 2000 total entries");
    return withMutationLock(context.store.path, async (locked) => {
      // openReadOnly detaches a snapshot: capture only AFTER both lock waits, from the saved path.
      // These locks serialize applies, not independent state DB writers.
      const db = await StateDb.openReadOnly(input.statePath);
      try {
        const facts = await missFacts(
          db,
          context.repoPath,
          context.repoKey,
          proposal.runId,
          proposal.run.head_sha,
          proposal.location,
        );
        // missFacts validates the supplied location through its immutable snapshot; it has no location result.
        if (
          canonicalJson(facts.run) !== canonicalJson(proposal.run) ||
          canonicalJson(facts.snapshot) !== canonicalJson(proposal.snapshot) ||
          canonicalJson(facts.distinct_from) !== canonicalJson(proposal.distinct_from)
        )
          throw new Error("saved miss identity changed");
      } finally {
        db.close();
      }
      if (!prior) {
        const pending = pendingSchema.parse({
          version: 1,
          status: "pending",
          proposal,
          reserved_at: appliedAt,
        });
        const serialized = `${JSON.stringify(pending, null, 2)}\n`;
        if (Buffer.byteLength(serialized) > MAX_PROPOSAL_BYTES) throw new Error("miss reservation too large");
        await atomicWriteText(path, serialized);
      } else {
        // A previous rename may have succeeded before directory sync failed.
        await syncWrittenDirectory(dir);
      }
      let learningId: string | null = null;
      if (proposal.candidate) {
        const loaded = await readStrictLearningSnapshot(context.store.path);
        const thread = `miss:${proposal.digest}`;
        const matches = loaded.learnings.filter((l) => l.source.thread === thread);
        if (matches.length > 1) throw new Error("duplicate miss learning");
        const priorLearning = matches[0];
        if (priorLearning) {
          if (
            priorLearning.kind !== "rule" ||
            priorLearning.scope !== "file" ||
            priorLearning.pattern !== proposal.candidate.pattern ||
            priorLearning.rule_id !== undefined ||
            (priorLearning.aliases?.length ?? 0) !== 0 ||
            priorLearning.statement !== proposal.candidate.statement ||
            priorLearning.source.pr !== (proposal.run.pr ?? 0) ||
            priorLearning.source.author !== "local" ||
            priorLearning.source.origin !== "cli"
          )
            throw new Error("half-applied learning conflict");
          learningId = priorLearning.id;
        } else {
          const next =
            loaded.learnings.reduce((n, l) => Math.max(n, Number(l.id.match(/^L-(\d{4})$/)?.[1] ?? 0)), 0) +
            1;
          if (next > 9999) throw new Error("learning id space exhausted");
          const learning = {
            ...proposal.candidate,
            id: `L-${String(next).padStart(4, "0")}`,
            source: { pr: proposal.run.pr ?? 0, thread, author: "local", origin: "cli" as const },
            hits: 0,
            last_hit: null,
            created: new Date().toISOString(),
          };
          const intent = await context.store.planLocked(locked, learning);
          serializeMissRecord(proposal, learning.id, appliedAt);
          if ((await context.store.ensureLocked(locked, intent)) === "conflict")
            throw new Error("learning mutation conflict");
          learningId = learning.id;
        }
      }
      const serialized = serializeMissRecord(proposal, learningId, appliedAt);
      await atomicWriteText(path, serialized);
      return result(proposal, path, learningId, false);
    });
  });
}
function result(proposal: MissProposal, record: string, learning_id: string | null, replay: boolean) {
  return {
    version: 1,
    status: "committed",
    replay,
    learning_id,
    record,
    digest: proposal.digest,
    exitCode: 0,
  };
}
export async function listMisses(input: { config: Config; repo: string; statePath?: string }) {
  const context = await resolveLearningContext({
    config: input.config,
    cwd: input.repo,
    gitRootPatterns: true,
  });
  const dir = await directory(context.repoKey, input.statePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const { records } =
    dir && (await safeDirectories(dir, false))
      ? await scanRecords(dir, context.repoKey)
      : { records: [] as ReturnType<typeof parseEntry>[] };
  return {
    version: 1,
    status: "listed",
    records: records
      .filter((record): record is ReturnType<typeof parseRecord> => !("status" in record))
      .sort((a, b) => Buffer.compare(Buffer.from(a.proposal.digest), Buffer.from(b.proposal.digest))),
    pending: records
      .filter((record) => "status" in record)
      .sort((a, b) => Buffer.compare(Buffer.from(a.proposal.digest), Buffer.from(b.proposal.digest))),
    exitCode: 0,
  };
}
