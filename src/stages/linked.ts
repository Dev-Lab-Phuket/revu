import type { LinkedEvidence } from "../context/linked.ts";
import type { ContextProvider } from "../context/provider.ts";
import type { ReviewInput } from "../types.ts";

export async function runLinkedStage(
  input: ReviewInput,
  provider: ContextProvider,
  linked: readonly string[],
  signal?: AbortSignal,
): Promise<LinkedEvidence> {
  if (!provider.linkedConsumers) return unavailable("linked consumer provider unavailable");
  try {
    const evidence = await provider.linkedConsumers(input, linked, signal);
    return { ...evidence, exact: false };
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    return unavailable(error instanceof Error ? error.message : String(error));
  }
}

function unavailable(diagnostic: string): LinkedEvidence {
  return {
    status: "unavailable",
    exact: false,
    symbols: [],
    consumers: [],
    provenance: [],
    diagnostics: [diagnostic],
    truncated: false,
  };
}
