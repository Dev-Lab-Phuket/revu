import type { ReviewTaskIdentity } from "../stages/review.ts";

export function taskIdentityKey(task: ReviewTaskIdentity): string {
  return [task.reviewer, task.model, task.variant, task.chunk_id, task.sample_index, task.task_index].join(
    "\0",
  );
}

export function abort(signal: AbortSignal | undefined): void {
  signal?.throwIfAborted();
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
}

export function aborted(signal: AbortSignal | undefined, error: unknown): boolean {
  return signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
}

export function validRunId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 255 &&
    ![...value].some((char) => {
      const code = char.charCodeAt(0);
      return code < 32 || code === 127;
    })
  );
}
