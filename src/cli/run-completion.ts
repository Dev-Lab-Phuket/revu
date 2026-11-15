import type { TaskCounts } from "../types.ts";

type Stage = { task_counts?: TaskCounts; complete?: boolean; failures?: unknown[] };

/** Combines stage accounting without inferring legacy successes. */
export function completeRun(...stages: Stage[]): {
  status: "completed" | "partial";
  task_counts: TaskCounts;
} {
  const task_counts = stages.reduce<TaskCounts>(
    (total, stage) => {
      const counts = stage.task_counts ?? { planned: 0, completed: 0, successful: 0, failed: 0 };
      return {
        planned: total.planned + counts.planned,
        completed: total.completed + counts.completed,
        successful: total.successful + counts.successful,
        failed: total.failed + counts.failed,
      };
    },
    { planned: 0, completed: 0, successful: 0, failed: 0 },
  );
  return {
    status: stages.every((stage) => stage.complete === true) ? "completed" : "partial",
    task_counts,
  };
}
