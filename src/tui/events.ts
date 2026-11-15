import type { OutputEvent } from "../output/protocol.ts";
import type { StoredOutputEvent } from "../output/stored-event.ts";
import type { Finding } from "../types.ts";

export interface TuiStage {
  state: "running" | "completed";
  duration_ms?: number;
  counts?: Record<string, number>;
}

export interface TuiProgress {
  completed: number;
  total: number;
}

export interface TuiState {
  run?: Extract<OutputEvent, { type: "run.started" }>;
  stages: Record<string, TuiStage>;
  review: TuiProgress;
  verifier: TuiProgress;
  tasks: Extract<OutputEvent, { type: "task.completed" }>[];
  taskKeys: Record<string, true>;
  findings: Finding[];
  persistedFindings: Finding[];
  ruleTextByFindingId: Record<string, string>;
  skipped?: Extract<OutputEvent, { type: "run.skipped" }>;
  retries: number;
  heartbeat?: Extract<OutputEvent, { type: "heartbeat" }>;
  liveTurns: Record<string, { reviewer: string; turns: number; max_turns: number }>;
  terminal?: Extract<OutputEvent, { type: "run.completed" | "run.failed" }>;
}

export const initialTuiState = (): TuiState => ({
  stages: {},
  review: { completed: 0, total: 0 },
  verifier: { completed: 0, total: 0 },
  tasks: [],
  taskKeys: {},
  findings: [],
  persistedFindings: [],
  ruleTextByFindingId: {},
  retries: 0,
  liveTurns: {},
});

export function reduceEvent(state: TuiState, event: OutputEvent): TuiState {
  switch (event.type) {
    case "run.started":
      return { ...state, run: event, review: { completed: 0, total: event.plan.review_runs } };
    case "stage.started":
      return { ...state, stages: { ...state.stages, [event.stage]: { state: "running" } } };
    case "stage.completed":
      return {
        ...state,
        stages: {
          ...state.stages,
          [event.stage]: {
            state: "completed",
            ...(event.duration_ms === undefined ? {} : { duration_ms: event.duration_ms }),
            ...(event.counts === undefined ? {} : { counts: event.counts }),
          },
        },
      };
    case "task.started":
      return state;
    case "task.failed":
    case "task.skipped":
    case "task.reused":
      return reduceEvent(state, {
        ...event,
        type: "task.completed",
        duration_ms: 0,
        findings_n: 0,
        completed: event.completed ?? 0,
        total: event.total ?? 0,
        remaining_est_ms: 0,
        ...(event.type === "task.reused" ? { reused: true } : {}),
      });
    case "task.completed": {
      const kind = event.kind ?? "ordinary";
      const key =
        event.task_id ?? [event.reviewer, kind, event.chunk_id ?? "", event.chunk, event.sample].join("\0");
      if (state.taskKeys[key]) return state;
      const tasks = [...state.tasks, event];
      if (event.classification === "gate")
        return { ...state, tasks, taskKeys: { ...state.taskKeys, [key]: true } };
      const isVerifier = event.reviewer === "verifier";
      const prior = isVerifier ? state.verifier : state.review;
      // Verifier batches can mix legacy completions with ID-bearing terminal failures.
      const progress =
        event.task_id && !isVerifier
          ? {
              completed: tasks.filter(
                (task) => task.task_id !== undefined && (task.reviewer === "verifier") === isVerifier,
              ).length,
              total: Math.max(prior.total, event.total),
            }
          : {
              completed: Math.max(prior.completed, event.completed),
              total: Math.max(prior.total, event.total),
            };
      const liveTurnsKey = event.task_id ?? event.reviewer;
      const liveTurns = { ...state.liveTurns };
      delete liveTurns[liveTurnsKey];
      return {
        ...state,
        tasks,
        taskKeys: { ...state.taskKeys, [key]: true },
        liveTurns,
        ...(event.reviewer === "verifier" ? { verifier: progress } : { review: progress }),
      };
    }
    case "finding.added":
      return {
        ...state,
        findings: [...state.findings, event.finding],
        ...(event.rule_text
          ? {
              ruleTextByFindingId: {
                ...state.ruleTextByFindingId,
                [event.finding.id]: event.rule_text,
              },
            }
          : {}),
      };
    case "retry": {
      const liveTurns = { ...state.liveTurns };
      delete liveTurns[event.reviewer];
      return { ...state, retries: state.retries + 1, liveTurns };
    }
    case "heartbeat": {
      if (state.terminal) return state;
      if (event.reviewer === undefined || event.turns === undefined || event.max_turns === undefined)
        return { ...state, heartbeat: event };
      return {
        ...state,
        heartbeat: event,
        liveTurns: {
          ...state.liveTurns,
          [event.task_id ?? event.reviewer]: {
            reviewer: event.reviewer,
            turns: event.turns,
            max_turns: event.max_turns,
          },
        },
      };
    }
    case "documentation.updated":
      return state;
    case "ask.completed":
      return state;
    case "run.completed":
    case "run.failed":
      return { ...state, terminal: event };
    case "run.skipped":
      return { ...state, skipped: event };
  }
}

export function replayEvents(events: Iterable<OutputEvent>): TuiState {
  let state = initialTuiState();
  for (const event of events) state = reduceEvent(state, event);
  return state;
}

export function replayStoredEvents(events: Iterable<StoredOutputEvent>): TuiState {
  return replayEvents(Array.from(events, ({ event }) => event));
}
