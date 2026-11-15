import { z } from "zod";
import askDefinition from "../../agents/ask/agent.json" with { type: "text" };
import askPrompt from "../../agents/ask/prompt.md" with { type: "text" };
import classifierDefinition from "../../agents/classifier/agent.json" with { type: "text" };
import classifierPrompt from "../../agents/classifier/prompt.md" with { type: "text" };
import fixVerifierDefinition from "../../agents/fix-verifier/agent.json" with { type: "text" };
import fixVerifierPrompt from "../../agents/fix-verifier/prompt.md" with { type: "text" };
import fixerDefinition from "../../agents/fixer/agent.json" with { type: "text" };
import fixerPrompt from "../../agents/fixer/prompt.md" with { type: "text" };
import gateDefinition from "../../agents/gate/agent.json" with { type: "text" };
import gatePrompt from "../../agents/gate/prompt.md" with { type: "text" };
import reviewerDefinition from "../../agents/reviewer/agent.json" with { type: "text" };
import reviewerPrompt from "../../agents/reviewer/prompt.md" with { type: "text" };
import verifierDefinition from "../../agents/verifier/agent.json" with { type: "text" };
import verifierPrompt from "../../agents/verifier/prompt.md" with { type: "text" };
import { framedDigest } from "../input/pack.ts";

export const registryAgentNames = [
  "reviewer",
  "verifier",
  "gate",
  "fix-verifier",
  "fixer",
  "classifier",
  "ask",
] as const;
export type RegistryAgentName = (typeof registryAgentNames)[number];
const AgentDefinitionSchema = z
  .object({
    name: z.enum(registryAgentNames),
    tools: z.array(z.string()),
    git_allow: z.array(z.string()),
    writes: z.boolean(),
    output: z.enum(["findings", "verdicts", "gate", "fix", "text"]),
    finalizer: z.string(),
  })
  .strict();
export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>;
export interface RegistryAgent extends AgentDefinition {
  prompt: string;
  promptBytes: Buffer;
  definitionBytes: Buffer;
}
export type AgentRegistry = Record<RegistryAgentName, RegistryAgent>;

const assets = {
  reviewer: [reviewerPrompt, reviewerDefinition as unknown as string],
  verifier: [verifierPrompt, verifierDefinition as unknown as string],
  gate: [gatePrompt, gateDefinition as unknown as string],
  "fix-verifier": [fixVerifierPrompt, fixVerifierDefinition as unknown as string],
  fixer: [fixerPrompt, fixerDefinition as unknown as string],
  classifier: [classifierPrompt, classifierDefinition as unknown as string],
  ask: [askPrompt, askDefinition as unknown as string],
} as const;

export function loadAgentRegistry(): AgentRegistry {
  return Object.fromEntries(registryAgentNames.map(loadAgent)) as AgentRegistry;
}

export function registryDigest(registry: AgentRegistry, agent?: RegistryAgentName): string {
  return framedDigest(
    "agent-registry",
    // Ask is independent of the review pipeline; preserve existing review cache identities.
    registryAgentNames
      .filter((name) => agent === "ask" || name !== "ask")
      .flatMap((name) => [registry[name].promptBytes, registry[name].definitionBytes]),
  );
}

function loadAgent(name: RegistryAgentName): [RegistryAgentName, RegistryAgent] {
  const [prompt, definition] = assets[name];
  const promptBytes = Buffer.from(prompt, "utf8");
  const definitionBytes = Buffer.from(definition, "utf8");
  return [
    name,
    {
      ...AgentDefinitionSchema.parse(JSON.parse(definition)),
      prompt: stripFrontmatter(prompt),
      promptBytes,
      definitionBytes,
    },
  ];
}

function stripFrontmatter(prompt: string): string {
  return prompt.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
}
