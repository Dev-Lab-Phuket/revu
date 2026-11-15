import type { Config } from "../config.ts";
import { HindsightClient, type HindsightStatus, type RecallHit } from "../memory/hindsight.ts";
import { type MemoryProvider, type TuiHitFilter, recallQueryCap } from "../memory/provider.ts";
import type { MatchedRule, ReviewInput } from "../types.ts";

export interface RecallClient {
  recall(
    queries: string[],
    limit?: number,
  ): Promise<{ status: HindsightStatus; hits: RecallHit[]; notes: string[] }>;
}
export interface RecallStageResult {
  status: HindsightStatus;
  hits: RecallHit[];
  notes: string[];
  queries: string[];
}

export function recallClientFor(config: Config, repoKey: string, devBankId?: string): RecallClientConfig {
  if (!config.hindsight.enabled) return null;
  try {
    const reviewBankId = renderReviewBank(config.hindsight.bank_template, repoKey);
    const includeDev = config.hindsight.recall_dev_bank ? devBankId : undefined;
    const notes =
      config.hindsight.recall_dev_bank && !devBankId
        ? ["dev recall unavailable: no authoritative bank id"]
        : [];
    const client = new HindsightClient({
      baseUrl: config.hindsight.url,
      reviewBankId,
      ...(includeDev ? { devBankId: includeDev } : {}),
      mutationTimeoutMs: config.hindsight.mutation_timeout_ms,
    });
    return notes.length ? { client, notes } : client;
  } catch (error) {
    return { status: "unavailable", hits: [], notes: [`memory unavailable: ${message(error)}`], queries: [] };
  }
}
export type RecallClientConfig =
  | RecallClient
  | MemoryProvider
  | null
  | RecallStageResult
  | { client: RecallClient; notes: string[] };

export async function runRecallStage(
  input: ReviewInput,
  rules: Map<string, MatchedRule[]>,
  client?: RecallClientConfig,
  repo?: string,
  filterTuiHits?: TuiHitFilter,
): Promise<RecallStageResult | undefined> {
  if (client === null) return undefined;
  const queries = buildRecallQueries(input, rules);
  if (!client || queries.length === 0)
    return { status: "unavailable", hits: [], notes: ["recall unavailable"], queries };
  if ("status" in client)
    return filterRecallResult({ ...client, queries }, repo ?? input.repo, filterTuiHits);
  const configured = "client" in client ? client : { client, notes: [] };
  try {
    if ("matchLearnings" in configured.client) {
      const hits = await configured.client.recall(repo ?? input.repo, queries, 5);
      return filterRecallResult(
        { status: "ok", hits, notes: configured.notes, queries },
        repo ?? input.repo,
        filterTuiHits,
      );
    }
    const result = await configured.client.recall(queries, 5);
    return filterRecallResult(
      { ...result, notes: [...configured.notes, ...result.notes], queries },
      repo ?? input.repo,
      filterTuiHits,
    );
  } catch (error) {
    return { status: "unavailable", hits: [], notes: [message(error)], queries };
  }
}

function filterRecallResult(
  result: RecallStageResult,
  repo: string,
  filter?: TuiHitFilter,
): RecallStageResult {
  return filter && result.status !== "unavailable" ? { ...result, hits: filter(repo, result.hits) } : result;
}

export function buildRecallQueries(input: ReviewInput, rules: Map<string, MatchedRule[]>): string[] {
  const files = input.changed_files
    .slice()
    .sort()
    .map((file) => `file ${clip(file, 200)} rejected accepted fixed`);
  const ruleIds = [...rules.values()].flatMap((items) => items.map((item) => item.rule_id)).sort();
  const ruleQueries = [...new Set(ruleIds)].map((id) => `rule ${clip(id, 200)} rejected accepted fixed`);
  const hunkQueries = input.hunks.map(
    (hunk) => `changed ${clip(hunk.file, 120)} ${clip(hunk.text.replace(/^[-+@].*$/gm, " "), 260)}`,
  );
  return balancedQueries([files, ruleQueries, hunkQueries], recallQueryCap);
}
function balancedQueries(categories: string[][], cap: number): string[] {
  const compact = categories.map((items) => [
    ...new Set(items.map((item) => clip(item, 500)).filter(Boolean)),
  ]);
  const total = compact.reduce((sum, items) => sum + items.length, 0);
  if (total <= cap) return compact.flat();
  const out: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; out.length < cap && compact.some((items) => index < items.length); index++) {
    for (const items of compact) {
      const item = items[index];
      if (item && !seen.has(item)) {
        seen.add(item);
        out.push(item);
        if (out.length === cap) break;
      }
    }
  }
  return out;
}

export function renderReviewBank(template: string, repoKey: string): string {
  validateRepoKey(repoKey);
  const repo = repoKey.replaceAll("/", "__");
  const bank = template.replaceAll("{repo}", repo);
  if (bad(bank) || bank.includes("..") || bank.includes("/") || !bank.startsWith("review::"))
    throw new Error("invalid review bank template");
  if (!/^review::[A-Za-z0-9._:-]+$/.test(bank)) throw new Error("invalid review bank template");
  return bank;
}
function validateRepoKey(repoKey: string): void {
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repoKey)) throw new Error("invalid GitHub repo key");
}
function bad(value: string): boolean {
  return Array.from(value).some((char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
  });
}
function clip(value: string, max: number): string {
  return Array.from(value)
    .map((char) => {
      const code = char.charCodeAt(0);
      return code < 32 || code === 127 ? " " : char;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}
function message(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
}
