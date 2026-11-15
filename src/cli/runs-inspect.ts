import { rerunManifestV3Digest } from "../input/chunk.ts";
import { validateOutputEvent } from "../output/protocol.ts";
import { DOCUMENTATION_VALIDATION_REASONS, TASK_FAILURE_REASONS } from "../runner/runner.ts";
import { redact } from "../runner/transport.ts";
import { StateDb } from "../state/db.ts";
import { ArtifactsExpiredError } from "../state/retention.ts";
import type { ReviewerTaskProvenance } from "../types.ts";

function attemptMetadata(provenance?: ReviewerTaskProvenance) {
  return (
    provenance && {
      location: provenance.location,
      attempts: provenance.attempts?.map(
        ({
          ordinal,
          purpose,
          outcome,
          application_prompt,
          effective_effort,
          variant_ignored,
          variant_downgraded,
        }) => ({
          ordinal,
          purpose,
          outcome,
          application_prompt,
          effective_effort,
          variant_ignored,
          variant_downgraded,
        }),
      ),
    }
  );
}

/** Deliberately project metadata, never serialize stored packs or whole events. */
export async function runRunsInspectCommand(input: {
  runId: string;
  includeOutput?: boolean;
  state?: StateDb;
  stdout?: (text: string) => void;
}): Promise<{ exitCode: number }> {
  const state = input.state ?? (await StateDb.open());
  try {
    const run = state.getRun(input.runId);
    if (!run) {
      input.stdout?.(JSON.stringify({ run_id: input.runId, unavailable: "run-not-found" }));
      return { exitCode: 1 };
    }
    let events: ReturnType<StateDb["listOutputEvents"]> = [];
    let eventStatus = "available";
    let eventsCapped = false;
    try {
      events = state.listOutputEvents(run.id, { limit: 1000 });
      for (const { event } of events) validateOutputEvent(event);
      const last = events.at(-1);
      if (events.length === 1000 && last)
        eventsCapped = state.listOutputEvents(run.id, { after: last.sequence, limit: 1 }).length > 0;
    } catch {
      eventStatus = "unavailable-or-corrupt";
      events = [];
    }
    const chunks: { chunk_id?: string; files?: string[]; unavailable?: string }[] = [];
    const recordedInputs = new Map<string, ReturnType<StateDb["getRunInput"]>>();
    for (const { event } of events) {
      if (event.type !== "run.started") continue;
      for (const ref of event.rerun?.chunks ?? []) {
        if (chunks.length >= 1000) break;
        if (!ref || typeof ref !== "object") {
          chunks.push({ unavailable: "input-corrupt" });
          continue;
        }
        if ("unavailable" in ref) {
          chunks.push({ unavailable: ref.unavailable });
          continue;
        }
        if (ref.version === 3) {
          try {
            if (rerunManifestV3Digest(ref.input_ref, ref.chunk_id) !== ref.digest)
              throw new Error("invalid recorded reference");
            if (!recordedInputs.has(ref.input_ref))
              recordedInputs.set(ref.input_ref, state.getRunInput(run.id, run.repo, ref.input_ref));
            const recorded = recordedInputs.get(ref.input_ref);
            const chunk = recorded?.chunks.find((item) => item.chunk.id === ref.chunk_id);
            chunks.push(
              chunk
                ? {
                    chunk_id: ref.chunk_id,
                    files: chunk.chunk.files.slice(0, 1000),
                    ...(chunk.chunk.files.length > 1000 ? { unavailable: "file-membership-capped" } : {}),
                  }
                : { chunk_id: ref.chunk_id, unavailable: "input-not-recorded" },
            );
          } catch (error) {
            chunks.push({
              chunk_id: ref.chunk_id,
              unavailable: error instanceof ArtifactsExpiredError ? "artifacts-expired" : "input-corrupt",
            });
          }
        } else {
          try {
            if (
              ref.version !== 2 ||
              !ref.chunk ||
              typeof ref.chunk.id !== "string" ||
              !Array.isArray(ref.chunk.files) ||
              !ref.chunk.files.every((file) => typeof file === "string")
            )
              throw new Error("corrupt legacy reference");
            chunks.push({ chunk_id: ref.chunk.id, files: ref.chunk.files.slice(0, 1000) });
          } catch {
            chunks.push({ unavailable: "input-corrupt" });
          }
        }
        if (chunks.length >= 1000) break;
      }
    }
    let outputs: unknown = undefined;
    if (input.includeOutput) {
      try {
        const rows = state.listReviewerOutputs(run.id);
        outputs = {
          rows: rows.slice(0, 1000),
          capped: rows.length > 1000,
          retention: "redacted; capped at 16 KiB per final response",
        };
      } catch (error) {
        outputs = {
          unavailable:
            error instanceof ArtifactsExpiredError ? "artifacts-expired" : "output-unavailable-or-corrupt",
        };
      }
    }
    const failedTasks = events.flatMap(({ event }) => {
      if (event.type !== "task.completed" || event.failed !== true) return [];
      const failure = event.failure;
      return [
        {
          task_id: event.task_id,
          reviewer: event.reviewer,
          chunk: event.chunk,
          sample: event.sample,
          stage: failure?.stage ?? "unavailable",
          model: event.model,
          ...(failure ? { failure } : {}),
          reason: failure?.reason_code
            ? TASK_FAILURE_REASONS[failure.reason_code]
            : "Failure details unavailable (not recorded by this version).",
          ...(failure?.validation_code
            ? {
                validation_detail: DOCUMENTATION_VALIDATION_REASONS[failure.validation_code],
                validation_basis:
                  failure.validation_phase === "initial"
                    ? "Initial parse result retained after available repair attempts; this is not a claim about the repair response."
                    : "Repair response validation result; valid initial candidate records may be retained independently.",
              }
            : {}),
        },
      ];
    });
    const result = {
      schema: 1,
      run: {
        id: run.id,
        repo: run.repo,
        pr: run.pr,
        mode: run.mode,
        status: run.status,
        profile: run.profile,
        started_at: run.started_at,
        finished_at: run.finished_at,
        planned: run.planned,
        completed: run.completed,
        successful: run.successful,
        failed: run.failed,
        cache: run.cache ?? null,
        tasks_reused: run.tasks_reused ?? null,
        tasks_total: run.tasks_total ?? null,
      },
      tasks: run.instances
        .slice(0, 1000)
        .map(
          ({ task_id, reviewer, model, variant, effective_effort, sample, chunk, provenance, ...rest }) => ({
            task_id,
            reviewer,
            model,
            variant,
            effective_effort,
            sample,
            chunk,
            chunk_id: rest.chunk_id,
            variant_ignored: rest.variant_ignored,
            variant_downgraded: rest.variant_downgraded,
            status: provenance?.attempts?.at(-1)?.outcome ?? "unavailable",
            provenance: attemptMetadata(provenance),
            timed_out: rest.timed_out,
            finalized_after_cap: rest.finalized_after_cap,
          }),
        ),
      tasks_omitted: Math.max(0, run.instances.length - 1000),
      failure_diagnostics: {
        rows: failedTasks,
        recorded: failedTasks.length,
        counted: run.failed ?? null,
        unavailable: Math.max(
          0,
          (run.failed ?? 0) - failedTasks.filter((task) => task.failure?.reason_code).length,
        ),
        ...(eventStatus !== "available" || eventsCapped ? { incomplete: true } : {}),
        note: "Only recorded failed tasks are listed. Missing historical details cannot be recovered; static failures may be reported in static checks.",
      },
      skipped: run.skipped,
      events: {
        status: eventStatus,
        capped: eventsCapped,
        rows: events.map(({ sequence, event }) => ({
          sequence,
          type: event.type,
          ts: event.ts,
          ...(event.type === "run.started"
            ? {
                profile: event.profile,
                reason: event.reason,
                base_sha: event.base_sha,
                head_sha: event.head_sha,
                scope: event.scope,
                scope_reason: event.scope_reason,
              }
            : {}),
          ...(event.type === "run.skipped" ? { reason: event.reason } : {}),
          ...(event.type === "task.completed"
            ? {
                task_id: event.task_id,
                reviewer: event.reviewer,
                sample: event.sample,
                chunk: event.chunk,
                status: event.failed === true ? "failed" : event.reused === true ? "reused" : "completed",
                ...(event.failure ? { failure: event.failure } : {}),
              }
            : {}),
          ...(["task.started", "task.failed", "task.skipped", "task.reused"].includes(event.type) &&
          "reviewer" in event &&
          "chunk" in event &&
          "sample" in event
            ? {
                task_id: event.task_id,
                chunk_id: event.chunk_id,
                reviewer: event.reviewer,
                sample: event.sample,
                chunk: event.chunk,
                kind: event.kind,
                variant: event.variant,
                reason: "reason" in event ? event.reason : undefined,
                status: event.type.slice(5),
              }
            : {}),
        })),
      },
      chunks: chunks.length ? chunks : [{ unavailable: "input-not-recorded" }],
      ...(input.includeOutput
        ? { reviewer_outputs: outputs }
        : {
            reviewer_outputs: {
              included: false,
              hint: "Use --include-output for retained redacted responses",
            },
          }),
      prompt_artifacts: {
        note: "Only explicit PR --debug-artifacts captures private prompts; see the capture path printed by that run. Legacy prompt bodies are unavailable.",
      },
      limitations:
        "Recorded metadata only, not proof of model coverage or recall. No source chunks or prompts included.",
    };
    input.stdout?.(
      JSON.stringify(
        result,
        (_key, value) => (typeof value === "string" ? redact(value, undefined) : value),
        2,
      ),
    );
    return { exitCode: 0 };
  } catch {
    input.stdout?.(JSON.stringify({ unavailable: "run-record-corrupt-or-unavailable" }));
    return { exitCode: 1 };
  } finally {
    if (!input.state) state.close();
  }
}
