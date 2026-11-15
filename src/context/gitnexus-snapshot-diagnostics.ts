/** Bounded host-only preparation telemetry; never accepts process text or paths. */
export const SNAPSHOT_PHASES = [
  "resolve",
  "setup",
  "clone",
  "preflight",
  "checkout",
  "pre_validation",
  "analysis",
  "post_validation",
  "metadata",
  "cleanup",
] as const;
export type SnapshotPhase = (typeof SNAPSHOT_PHASES)[number];
export interface SnapshotDiagnostics {
  readonly phases: readonly { readonly phase: SnapshotPhase; readonly elapsedMs: number }[];
  readonly totalMs: number;
  readonly leafCount: number | null;
  readonly blobBytes: number | null;
  readonly analyzerOutputBytes: number;
  readonly failure?: { readonly phase: SnapshotPhase; readonly code: string };
  readonly processCleanup: "settled" | "uncertain";
  readonly artifacts: "none" | "owned" | "retained";
}
export function snapshotTimings() {
  const started = performance.now();
  let since = started;
  let phase: SnapshotPhase = "resolve";
  const phases: { phase: SnapshotPhase; elapsedMs: number }[] = [];
  let failure: SnapshotDiagnostics["failure"];
  const record = () => {
    const now = performance.now();
    phases.push(Object.freeze({ phase, elapsedMs: Math.max(0, Math.round(now - since)) }));
    since = now;
  };
  return {
    enter(next: SnapshotPhase) {
      record();
      phase = next;
    },
    fail(code: string) {
      failure = Object.freeze({ phase, code });
    },
    get phase() {
      return phase;
    },
    finish(
      counts: Pick<
        SnapshotDiagnostics,
        "leafCount" | "blobBytes" | "analyzerOutputBytes" | "processCleanup" | "artifacts"
      >,
    ): SnapshotDiagnostics {
      record();
      return Object.freeze({
        ...counts,
        phases: Object.freeze(phases),
        totalMs: Math.max(0, Math.round(performance.now() - started)),
        ...(failure ? { failure } : {}),
      });
    },
  };
}
