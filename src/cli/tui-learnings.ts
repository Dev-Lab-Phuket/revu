import { type LearningStore, learningRecordHash } from "../memory/learnings.ts";
import type { TriageReceipt } from "../tui/actions.ts";
import type { Learning } from "../types.ts";
import { type LearningConflictsResult, type PromotionPreview, learningSourceLabel } from "./learnings.ts";

type EditableLearning = Partial<Pick<Learning, "statement" | "scope" | "pattern" | "rule_id">>;
type LearningMutations = Pick<LearningStore, "list" | "removeIfUnchanged" | "updateIfUnchanged">;

export interface TuiLearningItem {
  learning: Learning;
  recordHash: string;
  sourceLabel: string;
}

export interface TuiLearningCallbacks {
  list(): Promise<TuiLearningItem[]>;
  edit(input: { id: string; expectedRecordHash: string; fields: EditableLearning }): Promise<TriageReceipt>;
  remove(input: {
    id: string;
    expectedSourceThread: string;
    expectedRecordHash: string;
  }): Promise<TriageReceipt>;
  previewPromotion(id: string): Promise<PromotionPreview>;
  applyConfirmedPromotion(input: { preview: PromotionPreview; confirmed: boolean }): Promise<TriageReceipt>;
  conflicts(): Promise<LearningConflictsResult>;
}

export interface TuiLearningAdapterDeps {
  store: LearningMutations;
  previewPromotion(id: string): Promise<PromotionPreview>;
  applyPromotion(preview: PromotionPreview): Promise<{ exitCode: number }>;
  assessConflicts(): Promise<LearningConflictsResult>;
}

export function createTuiLearningCallbacks(deps: TuiLearningAdapterDeps): TuiLearningCallbacks {
  return {
    async list() {
      return (await deps.store.list()).map((learning) => ({
        learning,
        recordHash: learningRecordHash(learning),
        sourceLabel: learningSourceLabel(learning),
      }));
    },
    async edit(input) {
      return guarded(() => deps.store.updateIfUnchanged(input.id, input.expectedRecordHash, input.fields));
    },
    async remove(input) {
      return guarded(() =>
        deps.store.removeIfUnchanged(input.id, input.expectedSourceThread, input.expectedRecordHash),
      );
    },
    previewPromotion: deps.previewPromotion,
    async applyConfirmedPromotion(input) {
      if (!input.confirmed) return { status: "failed", message: "promotion not confirmed" };
      try {
        const result = await deps.applyPromotion(input.preview);
        return result.exitCode === 0
          ? { status: "committed" }
          : { status: "failed", message: `promotion exited ${result.exitCode}` };
      } catch (error) {
        return failure(error);
      }
    },
    conflicts: deps.assessConflicts,
  };
}

async function guarded(run: () => Promise<boolean>): Promise<TriageReceipt> {
  try {
    return (await run())
      ? { status: "committed" }
      : { status: "conflict", message: "learning changed; refresh and retry" };
  } catch (error) {
    return failure(error);
  }
}

function failure(error: unknown): TriageReceipt {
  const message = error instanceof Error ? error.message : String(error);
  return { status: /\b(stale|changed)\b/i.test(message) ? "conflict" : "failed", message };
}
