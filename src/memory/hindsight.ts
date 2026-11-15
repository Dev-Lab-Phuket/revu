import { createHash } from "node:crypto";
import type { Finding, Learning, Outcome } from "../types.ts";
import type { LearningStore } from "./learnings.ts";
import {
  type MemoryProvider,
  type RetentionResult,
  type TuiHitFilter,
  type TuiRetentionContext,
  recallQueryCap,
} from "./provider.ts";

export type HindsightStatus = "ok" | "partial" | "unavailable";
export interface RecallHit {
  id: string;
  text: string;
  score: number;
  tags: string[];
  source: "review" | "dev";
}
export interface RecallResult {
  status: HindsightStatus;
  hits: RecallHit[];
  notes: string[];
}
export interface RetainResult {
  status: HindsightStatus;
  retained: boolean;
  notes: string[];
}
type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;
const maxBytes = 512_000;
export const maxHits = 20;
const maxText = 2_000;

export class HindsightApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HindsightApiError";
  }
}

export class HindsightMemoryProvider implements MemoryProvider {
  readonly name = "hindsight";
  constructor(
    private readonly learnings: LearningStore,
    private readonly client: HindsightClient,
    private readonly filterTuiHits?: TuiHitFilter,
  ) {}
  async matchLearnings(_repo: string, changedFiles: string[]): Promise<Learning[]> {
    return this.learnings.matchMany(changedFiles);
  }
  async addLearning(_repo: string, learning: Learning): Promise<void> {
    await this.learnings.addLearning(learning);
  }
  async listLearnings(): Promise<Learning[]> {
    return this.learnings.list();
  }
  async removeLearning(_repo: string, id: string): Promise<void> {
    await this.learnings.remove(id);
  }
  async recordHit(_repo: string, id: string): Promise<void> {
    await this.learnings.recordHits([id]);
  }
  async recall(repo: string, queries: string[], limit = 5): Promise<RecallHit[]> {
    const hits = (await this.client.recall(queries, this.filterTuiHits ? maxHits : limit)).hits;
    return (this.filterTuiHits ? this.filterTuiHits(repo, hits) : hits).slice(0, limit);
  }
  retainOutcome(
    _repo: string,
    finding: Finding,
    outcome: Outcome,
    note?: string,
    context?: TuiRetentionContext,
  ): Promise<RetentionResult> {
    return this.client.retainOutcome(finding, outcome, note, context);
  }
  check(): Promise<{ ok: boolean; detail: string }> {
    return this.client.check();
  }
}

export class HindsightClient {
  private readonly baseUrl: URL;
  private readonly reviewBankId: string;
  private readonly devBankId: string | undefined;
  private readonly fetcher: FetchLike;
  private readonly timeoutMs: number;
  private readonly recallTimeoutMs: number;
  private readonly recallBudgetMs: number;
  private readonly mutationTimeoutMs: number;
  private readonly token: string | undefined;
  constructor(opts: {
    baseUrl?: string;
    reviewBankId: string;
    devBankId?: string;
    fetch?: FetchLike;
    timeoutMs?: number;
    recallTimeoutMs?: number;
    recallBudgetMs?: number;
    mutationTimeoutMs?: number;
    bearerToken?: string;
  }) {
    this.baseUrl = cleanBaseUrl(opts.baseUrl ?? "http://localhost:8888");
    this.reviewBankId = validateReviewBank(opts.reviewBankId);
    this.devBankId = opts.devBankId;
    this.fetcher = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 3_000;
    // Recall does semantic retrieval, unlike health/profile reads. Keep timeoutMs
    // as a request-timeout override for existing injected clients.
    this.recallTimeoutMs = opts.recallTimeoutMs ?? opts.timeoutMs ?? 15_000;
    // Allow multi-second queries across up to eight queries per bank, while
    // bounding optional review + dev recall together (not 15s per query × 16).
    this.recallBudgetMs = opts.recallBudgetMs ?? 60_000;
    this.mutationTimeoutMs = opts.mutationTimeoutMs ?? 15_000;
    this.token = opts.bearerToken ?? process.env.HINDSIGHT_API_TOKEN;
  }
  static reviewBankId(repoKey: string): string {
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repoKey)) throw new Error("invalid GitHub repo key");
    const [owner, repo] = repoKey.split("/");
    return `review::${owner}__${repo}`;
  }
  async check(): Promise<{ ok: boolean; detail: string }> {
    try {
      await this.request("GET", "/health");
      return { ok: true, detail: "ok" };
    } catch (error) {
      return { ok: false, detail: safeMessage(error) };
    }
  }
  async profile(): Promise<{ status: HindsightStatus; profile?: unknown; notes: string[] }> {
    try {
      return {
        status: "ok",
        profile: await this.request(
          "GET",
          `/v1/default/banks/${encodeURIComponent(this.reviewBankId)}/profile`,
        ),
        notes: [],
      };
    } catch (error) {
      return { status: "unavailable", notes: [safeMessage(error)] };
    }
  }
  async recall(queries: string[], limit = 5): Promise<RecallResult> {
    const clean = queries
      .map((q) => clip(q, 500))
      .filter(Boolean)
      .slice(0, recallQueryCap);
    const hits = new Map<string, RecallHit>();
    const notes: string[] = [];
    const deadline = Date.now() + this.recallBudgetMs;
    let budgetExhausted = false;
    for (const bank of [
      { id: this.reviewBankId, source: "review" as const },
      ...(this.devBankId ? [{ id: this.devBankId, source: "dev" as const }] : []),
    ]) {
      for (const query of clean) {
        try {
          if (Date.now() >= deadline) {
            budgetExhausted = true;
            break;
          }
          const json = await this.request(
            "POST",
            `/v1/default/banks/${encodeURIComponent(bank.id)}/memories/recall`,
            { query, limit: Math.min(limit, maxHits) },
            false,
            Math.min(this.recallTimeoutMs, deadline - Date.now()),
          );
          for (const hit of parseHits(json, bank.source, notes))
            hits.set(hit.id, better(hits.get(hit.id), hit));
        } catch (error) {
          const msg = safeMessage(error);
          if (bank.source === "review" && msg.includes("HTTP 404")) addNote(notes, "review bank not created");
          else addNote(notes, `${bank.source} recall unavailable: ${msg}`);
        }
        if (Date.now() >= deadline) {
          budgetExhausted = true;
          break;
        }
      }
      if (budgetExhausted) break;
    }
    if (budgetExhausted) addNote(notes, "recall budget exhausted");
    const list = [...hits.values()].sort(hitSort).slice(0, maxHits);
    return { status: notes.length ? (list.length ? "partial" : "unavailable") : "ok", hits: list, notes };
  }
  async retainOutcome(
    finding: Finding,
    outcome: Outcome,
    note?: string,
    context?: TuiRetentionContext,
  ): Promise<RetainResult> {
    try {
      await this.ensureReviewBank();
      const fp = finding.fingerprint ?? finding.id;
      const content = clip(
        [
          `Outcome: ${outcome}`,
          `File: ${finding.file}:${finding.line}`,
          `Rule: ${finding.rule_id ?? finding.kind}`,
          `Title: ${finding.title}`,
          finding.body,
          note ? `Note: ${note}` : "",
          context
            ? `Source: tui; action: ${context.actionId}; run: ${context.runId}; target: ${context.targetFingerprint}; author: ${context.author}; phase: ${context.phase}; outcome: ${outcome}; retention: 2`
            : "",
        ].join("\n"),
        maxText,
      );
      await this.request(
        "POST",
        `/v1/default/banks/${encodeURIComponent(this.reviewBankId)}/memories`,
        {
          items: [{ content, tags: tagsFor(finding, outcome, context) }],
          sync: true,
          operation_id: deterministicUuid(
            context
              ? `retention:2:source:tui:action:${context.actionId}:run:${context.runId}:target:${context.targetFingerprint}:phase:${context.phase}:outcome:${outcome}`
              : `retention:2:bank:${this.reviewBankId}:source:feedback:target:${fp}:outcome:${outcome}`,
          ),
        },
        true,
      );
      return { status: "ok", retained: true, notes: [] };
    } catch (error) {
      return { status: "unavailable", retained: false, notes: [safeMessage(error)] };
    }
  }
  private async ensureReviewBank(): Promise<void> {
    await this.request(
      "PUT",
      `/v1/default/banks/${encodeURIComponent(this.reviewBankId)}`,
      {
        name: this.reviewBankId,
        mission: "Store revu review outcomes for this repository.",
        disposition: { skepticism: 1, literalism: 1, empathy: 1 },
      },
      true,
    );
  }
  private async request(
    method: string,
    path: string,
    body?: unknown,
    mutate = false,
    timeoutMs = mutate ? this.mutationTimeoutMs : this.timeoutMs,
  ): Promise<unknown> {
    if (mutate && !this.reviewBankId.startsWith("review::"))
      throw new HindsightApiError("refusing non-review mutation");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = { accept: "application/json" };
      if (body !== undefined) headers["content-type"] = "application/json";
      if (this.token) headers.authorization = `Bearer ${this.token}`;
      const res = await this.fetcher(new URL(path, this.baseUrl), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await readBounded(res);
      if (!res.ok) throw new HindsightApiError(`HTTP ${res.status}`);
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        throw new HindsightApiError("invalid JSON response");
      }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw new HindsightApiError("timeout");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

function cleanBaseUrl(value: string): URL {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("invalid Hindsight URL");
  return url;
}
function validateReviewBank(id: string): string {
  if (!/^review::[A-Za-z0-9._-]+__[A-Za-z0-9._-]+$/.test(id)) throw new Error("invalid review bank id");
  return id;
}
async function readBounded(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return await res.text();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new HindsightApiError("response too large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(out);
}
function parseHits(json: unknown, source: RecallHit["source"], notes: string[]): RecallHit[] {
  const raw =
    typeof json === "object" && json !== null && Array.isArray((json as { results?: unknown }).results)
      ? (json as { results: unknown[] }).results
      : undefined;
  if (!raw) throw new HindsightApiError("malformed recall response");
  const hits: RecallHit[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) {
      addNote(notes, "skipped malformed recall item");
      continue;
    }
    const r = item as Record<string, unknown>;
    const id = typeof r.id === "string" ? clip(r.id, 200) : "";
    const text =
      typeof r.text === "string"
        ? clip(r.text, maxText)
        : typeof r.content === "string"
          ? clip(r.content, maxText)
          : "";
    if (!id || !text) {
      addNote(notes, "skipped malformed recall item");
      continue;
    }
    const score = typeof r.score === "number" ? r.score : typeof r.relevance === "number" ? r.relevance : 0;
    const tags = Array.isArray(r.tags)
      ? r.tags
          .filter((t): t is string => typeof t === "string")
          .slice(0, 20)
          .map((t) => clip(t, 100))
      : [];
    hits.push({ id, text, score, tags, source });
  }
  return hits;
}
function better(old: RecallHit | undefined, hit: RecallHit): RecallHit {
  return !old || hit.score > old.score ? hit : old;
}
function hitSort(a: RecallHit, b: RecallHit): number {
  return b.score - a.score || a.text.localeCompare(b.text) || a.id.localeCompare(b.id);
}
function addNote(notes: string[], note: string): void {
  if (!notes.includes(note)) notes.push(note);
}
function deterministicUuid(value: string): string {
  const bytes = createHash("sha256").update(value).digest().subarray(0, 16);
  const version = bytes[6] ?? 0;
  const variant = bytes[8] ?? 0;
  bytes[6] = (version & 0x0f) | 0x40;
  bytes[8] = (variant & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function tagsFor(finding: Finding, outcome: Outcome, context?: TuiRetentionContext): string[] {
  return [
    "outcome",
    `outcome:${outcome}`,
    `file:${clip(finding.file, 100)}`,
    `rule:${clip(finding.rule_id ?? finding.kind, 100)}`,
    ...(context
      ? [
          "source:tui",
          `target:${context.targetFingerprint}`,
          `action:${context.actionId}`,
          `run:${context.runId}`,
          `phase:${context.phase}`,
          `author:${context.author}`,
          "retention:2",
        ]
      : []),
  ];
}

function clip(value: string, max: number): string {
  return [...value]
    .map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? " " : c))
    .join("")
    .slice(0, max);
}
function safeMessage(error: unknown): string {
  return error instanceof Error
    ? error.message.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, 200)
    : String(error).slice(0, 200);
}
