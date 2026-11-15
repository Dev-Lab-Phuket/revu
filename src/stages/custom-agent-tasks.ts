import type { ReviewChunk } from "../input/chunk.ts";
import { type ResolvedCustomAgent, matchesCustomAgent } from "../rules/custom-agents.ts";

export interface CustomAgentTask {
  readonly chunk: ReviewChunk;
  readonly chunkIndex: number;
  readonly agent: ResolvedCustomAgent;
  readonly reviewer: ResolvedCustomAgent["identity"];
  readonly sample: 0;
}

export function planCustomAgentTasks(
  chunks: readonly ReviewChunk[],
  agents: readonly ResolvedCustomAgent[],
): CustomAgentTask[] {
  return chunks.flatMap((chunk, chunkIndex) =>
    agents
      .filter((agent) => matchesCustomAgent(agent, chunk.changed_files))
      .map((agent) => ({ chunk, chunkIndex, agent, reviewer: agent.identity, sample: 0 })),
  );
}
