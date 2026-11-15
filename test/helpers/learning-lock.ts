import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LearningMutationLock, LearningStore, withMutationLock } from "../../src/memory/learnings.ts";

export async function withTestLearningStore<T>(fn: (store: LearningStore) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "revu-learning-lock-"));
  try {
    return await fn(new LearningStore(join(await realpath(dir), "learnings.yaml")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function withTestLearningLock<T>(
  store: LearningStore,
  fn: (locked: LearningMutationLock) => T | Promise<T>,
): Promise<T> {
  return withMutationLock(store.path, async (locked) => fn(locked));
}
