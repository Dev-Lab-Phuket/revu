import type { z } from "zod";
import type { GitNexusGraphBinding } from "../context/gitnexus-snapshot.ts";
import type { BudgetMeter } from "./budget.ts";
import type { EvidenceRecorder } from "./evidence.ts";

export interface GitNexusToolConfig {
  launcher: string;
  cwd: string;
  repo: string;
  binding?: GitNexusGraphBinding;
}

export interface ToolContext {
  root: string;
  budget: BudgetMeter;
  evidence: EvidenceRecorder;
  ignore: string[];
  gitnexus?: GitNexusToolConfig;
  signal?: AbortSignal;
}

export interface ToolDefinition<Input, Output> {
  name: string;
  schema: z.ZodType<Input>;
  weight(input: Input): number;
  run(input: Input, ctx: ToolContext): Promise<Output>;
}
