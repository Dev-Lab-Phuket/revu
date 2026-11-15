import type { Config } from "../config.ts";
import type { DecisionClient, DecisionQuestion, DecisionResult } from "../runner/decision.ts";
import type { DecisionInput, DecisionMode, DecisionQuestionId } from "../state/db.ts";
import {
  type DecisionCalibration,
  buildDecisionState,
  calibrateAnswer,
  calibrationFor,
} from "./decision-state.ts";

export interface DecisionDefinition extends DecisionQuestion {
  version: string;
}

export const DECISION_QUESTIONS: Record<DecisionQuestionId, DecisionDefinition> = {
  gate: {
    type: "choice",
    criteria: { full: "Review all changes.", light: "Review reduced scope.", skip: "Skip review." },
    version: "2",
    instructions: "Choose full unless the change is clearly safe for light or skip.",
  },
  second_sample: {
    type: "noul",
    version: "2",
    instructions: "Will a second review sample find a distinct real issue?",
  },
  verify_prefilter: {
    type: "noul",
    version: "2",
    instructions: "Is this review finding real?",
  },
  reply: {
    type: "choice",
    criteria: {
      accepted: "The author accepts the finding.",
      fixed: "The finding was fixed.",
      instruction: "The reply gives future guidance.",
      open: "No outcome is stated.",
      question: "The reply asks for clarification.",
      rejected: "The author rejects the finding.",
    },
    version: "2",
    instructions: "Classify this review-thread reply by outcome.",
  },
};

export interface DecisionRecorder {
  insertDecision(input: DecisionInput): string;
  markDecisionUsed(id: string): boolean;
  labelDecision(input: { id: string; label: string | null; label_source: string | null }): boolean;
}

export interface DecisionCoordinatorOptions {
  client: DecisionClient | null;
  config: Config["decisions"];
  calibration: DecisionCalibration[];
  recorder?: DecisionRecorder;
  repo: string;
  runId?: string | null;
  now?: () => Date;
  warn?: (message: string) => void;
}

export interface CoordinatedDecision {
  answer: { p_true: number } | { probs: Record<string, number> } | null;
  mode: DecisionMode | "off";
  rowId: string | null;
}

export class DecisionCoordinator {
  readonly #client: DecisionClient | null;
  readonly #config: Config["decisions"];
  readonly #calibration: DecisionCalibration[];
  readonly #recorder: DecisionRecorder | undefined;
  readonly #repo: string;
  readonly #runId: string | null;
  readonly #now: () => Date;
  readonly #warn: (message: string) => void;

  constructor(options: DecisionCoordinatorOptions) {
    this.#client = options.client;
    this.#config = options.config;
    this.#calibration = options.calibration;
    this.#recorder = options.recorder;
    this.#repo = options.repo;
    this.#runId = options.runId ?? null;
    this.#now = options.now ?? (() => new Date());
    this.#warn = options.warn ?? (() => {});
  }

  get model(): string {
    return this.#client?.model || "unavailable";
  }

  effectiveMode(question: DecisionQuestionId): DecisionMode | "off" {
    const client = this.#client;
    if (this.#config[question].mode === "off" || this.#config.backend === "off" || !client) return "off";
    return this.#effectiveMode(question, client.model);
  }

  async ask(
    question: DecisionQuestionId,
    subjectKey: string,
    source: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<CoordinatedDecision> {
    const client = this.#client;
    if (this.#config[question].mode === "off" || this.#config.backend === "off" || !client)
      return { answer: null, mode: "off", rowId: null };
    const initialModel = client.model;
    const definition = DECISION_QUESTIONS[question];
    let state: ReturnType<typeof buildDecisionState>;
    try {
      state = buildDecisionState(source, definition.instructions, definition.version, definition.criteria);
    } catch {
      this.#warn("decision state unavailable");
      return { answer: null, mode: "off", rowId: null };
    }
    if (!state) return { answer: null, mode: "off", rowId: null };
    let result: DecisionResult | null = null;
    try {
      result = await client.decide(state.state, { [question]: definition }, signal);
    } catch {
      this.#warn("decision backend unavailable");
    }
    const resolvedModel = result?.model ?? initialModel;
    const resolvedMode = this.#effectiveMode(question, resolvedModel);
    let raw = result?.answers[question] as { p_true: number } | { probs: Record<string, number> } | undefined;
    const calibration = this.#calibrationFor(question, resolvedModel);
    let calibrated: { p_true: number } | { probs: Record<string, number> } | null = null;
    try {
      calibrated = raw ? calibrateAnswer(raw, calibration) : null;
    } catch {
      raw = undefined;
    }
    const answer = resolvedMode === "active" && !result?.truncated ? calibrated : null;
    const rowId = this.#record({
      run_id: this.#runId,
      repo: this.#repo,
      question,
      subject_key: subjectKey,
      state_digest: state.digest,
      state_json: JSON.stringify(state.state),
      probs_json: raw ? JSON.stringify({ raw, calibrated }) : null,
      model: resolvedModel,
      mode: resolvedMode,
      input_tokens: result?.input_tokens ?? null,
      truncated: result?.truncated ?? null,
      latency_ms: result?.latency_ms ?? null,
      created_at: this.#now().toISOString(),
    });
    return { answer, mode: resolvedMode, rowId };
  }

  markUsed(rowId: string | null): void {
    if (!rowId) return;
    try {
      this.#recorder?.markDecisionUsed(rowId);
    } catch {
      this.#warn("decision record update failed");
    }
  }

  label(rowId: string | null, label: string, source: string): void {
    if (!rowId) return;
    try {
      this.#recorder?.labelDecision({ id: rowId, label, label_source: source });
    } catch {
      this.#warn("decision record update failed");
    }
  }

  dropBelow(question: "verify_prefilter"): number {
    return this.#config[question].drop_below;
  }

  #effectiveMode(question: DecisionQuestionId, model: string): DecisionMode {
    return this.#config[question].mode === "active" && this.#calibrationFor(question, model)
      ? "active"
      : "shadow";
  }

  #calibrationFor(question: DecisionQuestionId, model: string): DecisionCalibration | undefined {
    const definition = DECISION_QUESTIONS[question];
    return calibrationFor(
      this.#calibration,
      model,
      question,
      Object.keys(definition.criteria ?? {}).sort(),
      definition.version,
    );
  }

  #record(input: DecisionInput): string | null {
    try {
      return this.#recorder?.insertDecision(input) ?? null;
    } catch {
      this.#warn("decision record failed");
      return null;
    }
  }
}
