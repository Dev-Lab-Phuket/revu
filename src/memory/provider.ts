// DESIGN §8/§14d. Memory providers: learnings plus prior outcomes.

import type { Finding, Learning, Outcome } from "../types.ts";
import type { RecallHit } from "./hindsight.ts";

export type TuiHitFilter = (repo: string, hits: RecallHit[]) => RecallHit[];

export const recallQueryCap = 8;

export interface TuiRetentionContext {
  source: "tui";
  actionId: string;
  runId: string;
  targetFingerprint: string;
  author: string;
  phase: "apply" | "undo";
  learning?: string;
}
export interface RetentionResult {
  retained: boolean;
  notes: string[];
}

export interface MemoryProvider {
  readonly name: string;
  /** Learnings whose pattern/rule_id match the changed files. */
  matchLearnings(repo: string, changedFiles: string[]): Promise<Learning[]>;
  addLearning(repo: string, learning: Learning): Promise<void>;
  listLearnings(repo: string): Promise<Learning[]>;
  removeLearning(repo: string, id: string): Promise<void>;
  recordHit(repo: string, id: string): Promise<void>;
  /** Prior-history recall for the prompt. */
  recall(repo: string, queries: string[], limit?: number): Promise<RecallHit[]>;
  /** Retain a finding outcome. TUI context preserves durable action identity. */
  retainOutcome(
    repo: string,
    finding: Finding,
    outcome: Outcome,
    note?: string,
    context?: TuiRetentionContext,
  ): Promise<RetentionResult>;
  check(): Promise<{ ok: boolean; detail: string }>;
}
