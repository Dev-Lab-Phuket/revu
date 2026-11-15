import { createHash } from "node:crypto";
import { LearningStore } from "../memory/learnings.ts";
import type { MemoryProvider } from "../memory/provider.ts";
import type { Learning } from "../types.ts";
import { legacyReviewDirectories, localReviewRoot } from "./local-repo.ts";

// Read-through only: historical triage continues owning its original records and store.
export async function withLegacyLocalLearnings(
  memory: MemoryProvider,
  root: string,
  current: string,
  mode: "user" | "repo",
): Promise<MemoryProvider> {
  if (mode === "repo") return memory;
  if ((await localReviewRoot(current).catch(() => undefined)) !== root) return memory;
  const directories = [...new Set([current, ...(await legacyReviewDirectories(root))])];
  const stores = directories
    .filter((path) => path !== root)
    .map((path) => {
      const key = `local/${createHash("sha1").update(path).digest("hex").slice(0, 12)}`;
      return LearningStore.forRepo(mode, key, path);
    });
  const routes = new Map<string, { store: LearningStore; id: string }>();
  const project = async (repo: string): Promise<Learning[]> => {
    const primary = await memory.listLearnings(repo);
    const used = new Set(primary.map((learning) => learning.id));
    const result = [...primary];
    const primaryPath = LearningStore.forRepo(mode, repo, current).path;
    const seen = new Set<string>([primaryPath]);
    let next = 9999;
    for (const store of stores) {
      if (seen.has(store.path)) continue;
      seen.add(store.path);
      for (const learning of await store.list()) {
        while (next >= 0 && used.has(`L-${String(next).padStart(4, "0")}`)) next--;
        if (next < 0) return result;
        const id = `L-${String(next--).padStart(4, "0")}`;
        used.add(id);
        routes.set(id, { store, id: learning.id });
        result.push({ ...learning, id });
      }
    }
    return result;
  };
  let projection: Promise<Learning[]> | undefined;
  const list = (repo: string) => (projection ??= project(repo));
  return {
    name: memory.name,
    listLearnings: list,
    matchLearnings: async (repo, files) => LearningStore.matchLoaded(await list(repo), files),
    recordHit: async (repo, id) => {
      const route = routes.get(id);
      if (route) await route.store.recordHits([route.id]);
      else await memory.recordHit(repo, id);
    },
    addLearning: memory.addLearning.bind(memory),
    removeLearning: memory.removeLearning.bind(memory),
    recall: memory.recall.bind(memory),
    retainOutcome: memory.retainOutcome.bind(memory),
    check: memory.check.bind(memory),
  };
}
