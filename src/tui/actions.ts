export type TriageOutcome = "accepted" | "rejected" | "question";
export type TriageReceiptStatus = "committed" | "pending" | "conflict" | "failed" | "aborted";

export interface TriageFindingRef {
  runId: string;
  id: string;
}

export interface TriageLearningProposal {
  reason: string;
  candidate: {
    kind: "exception" | "rule" | "preference";
    scope?: "file" | "path" | "rule" | "repo" | undefined;
    pattern?: string | undefined;
    rule_id?: string | undefined;
    statement: string;
  };
}

export interface TriageReceipt {
  status: TriageReceiptStatus;
  actionId?: string;
  refreshedRevision?: number;
  message?: string;
  /** The finding this receipt actually affected. Always present for
   * `undoLast`, since undo is session-level — it undoes the last action in
   * the session, not necessarily the finding the UI had selected when `u`
   * was pressed. The UI must treat this, never the finding it requested
   * against, as authoritative for cache invalidation and status display. */
  affected?: {
    runId: string;
    findingId: string;
    repo?: string;
    pr?: number | null;
    fingerprint?: string;
    /** The outcome undo restored the finding to. */
    restoredOutcome?: "open" | TriageOutcome;
  };
}

export interface LoadedTriage {
  finding: TriageFindingRef;
  outcome: "open" | TriageOutcome;
  revision: number;
}

export interface TriageCallbacks {
  loadTriage(finding: TriageFindingRef): Promise<LoadedTriage>;
  proposeReject(input: { finding: TriageFindingRef; reason: string }): Promise<TriageLearningProposal>;
  applyTriage(input: {
    finding: TriageFindingRef;
    outcome: TriageOutcome;
    expectedRevision: number;
    requestId?: string;
    proposal?: TriageLearningProposal;
  }): Promise<TriageReceipt>;
  /** Session-level: undoes the last triage action in this session, not a
   * specific finding. `finding` only resolves which repo/session to undo
   * within — never the undo's target and never an optimistic-concurrency
   * token. The receipt's `affected` field identifies what was restored. */
  undoLast(input: { finding: TriageFindingRef }): Promise<TriageReceipt>;
}

export interface FixPromptCopyReceipt {
  status: "committed" | "failed";
  /** Where the prompt(s) landed (e.g. "clipboard", a file path). Honest
   * display data — never assumed by the caller. */
  destination?: string;
  /** Set by `copyFixPromptAll`: how many of the requested findings were
   * actually copied (may be less than requested). */
  count?: number;
  message?: string;
}

export interface TuiSystemCallbacks {
  copyFixPrompt(finding: TriageFindingRef): Promise<FixPromptCopyReceipt>;
  /** Exactly one request for every selected finding at once — never looped
   * per finding by the caller. */
  copyFixPromptAll(input: { runId: string; ids: string[] }): Promise<FixPromptCopyReceipt>;
}

export interface TuiRerunCallbacks {
  /** `signal` aborts an in-flight rerun (Ctrl-C/q while pending); the
   * callback owns honoring it and returning/throwing accordingly — the UI
   * never assumes abort succeeded beyond what the settled promise reports. */
  rerunChunk(input: TriageFindingRef & { signal: AbortSignal }): Promise<TriageReceipt>;
}

export interface TuiAskReceipt {
  status: "completed" | "refused" | "aborted" | "failed";
  message?: string;
  answer: string;
  citations: { path: string; line: number; end_line?: number; quote?: string }[];
  dropped_citations: number;
  uncited: boolean;
  answer_truncated: boolean;
  runId?: string;
  head_sha?: string;
  base_sha?: string;
  model?: string;
  limitations: string[];
  usage: {
    input: number;
    cache_read: number;
    cache_write: number;
    output: number;
    reasoning: number;
    turns: number;
  };
  usage_detail_complete?: boolean;
  cost_usd: number;
  cost_complete: boolean;
}

export interface TuiAskCallbacks {
  ask(input: TriageFindingRef & { question: string; signal: AbortSignal }): Promise<TuiAskReceipt>;
}
