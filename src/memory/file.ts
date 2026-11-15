import type { Finding, Learning, Outcome } from "../types.ts";
import type { RecallHit } from "./hindsight.ts";
import { LearningStore } from "./learnings.ts";
import type { MemoryProvider, RetentionResult, TuiRetentionContext } from "./provider.ts";

export interface OutcomeStore {
  retainOutcome(repo: string, finding: Finding, outcome: Outcome, note?: string): Promise<void> | void;
  recallOutcomes(repo: string, queries: string[], limit: number): Promise<RecallHit[]> | RecallHit[];
}

export class FileMemoryProvider implements MemoryProvider {
  readonly name = "file";
  constructor(
    private readonly learnings: LearningStore,
    private readonly outcomes: OutcomeStore,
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
  async recall(repo: string, queries: string[], limit = 20): Promise<RecallHit[]> {
    const learningHits = LearningStore.matchLoaded(await this.learnings.list(), filesFrom(queries)).map(
      (learning): RecallHit => ({
        id: learning.id,
        text: learning.statement,
        score: 1,
        tags: [
          "learning",
          `scope:${learning.pattern}`,
          ...(learning.rule_id ? [`rule:${learning.rule_id}`] : []),
        ],
        source: "review",
      }),
    );
    const outcomeHits = await this.outcomes.recallOutcomes(repo, queries, limit);
    return [...learningHits, ...outcomeHits].slice(0, limit);
  }
  async retainOutcome(
    repo: string,
    finding: Finding,
    outcome: Outcome,
    note?: string,
    context?: TuiRetentionContext,
  ): Promise<RetentionResult> {
    if (context?.source === "tui") return { retained: true, notes: [] };
    await this.outcomes.retainOutcome(repo, finding, outcome, note);
    return { retained: true, notes: [] };
  }
  async check(): Promise<{ ok: boolean; detail: string }> {
    return { ok: true, detail: "file memory available" };
  }
}

export class InMemoryOutcomeStore implements OutcomeStore {
  private readonly rows: RecallHit[] = [];
  retainOutcome(repo: string, finding: Finding, outcome: Outcome, note?: string): void {
    this.rows.push({
      id: finding.fingerprint ?? finding.id,
      text: [
        `Outcome: ${outcome}`,
        `File: ${finding.file}:${finding.line}`,
        `Rule: ${finding.rule_id ?? finding.kind}`,
        finding.title,
        note ?? "",
      ]
        .filter(Boolean)
        .join("\n"),
      score: 1,
      tags: [
        `repo:${repo}`,
        `file:${finding.file}`,
        `rule:${finding.rule_id ?? finding.kind}`,
        `outcome:${outcome}`,
      ],
      source: "review",
    });
  }
  recallOutcomes(repo: string, queries: string[], limit: number): RecallHit[] {
    const q = queries.join("\n");
    return this.rows
      .filter(
        (row) =>
          row.tags.includes(`repo:${repo}`) &&
          row.tags.some((tag) => q.includes(tag.slice(tag.indexOf(":") + 1))),
      )
      .slice(0, limit);
  }
}
function filesFrom(queries: string[]): string[] {
  return queries.flatMap((q) => q.match(/[A-Za-z0-9._/-]+\.[A-Za-z0-9]+/g) ?? []);
}
