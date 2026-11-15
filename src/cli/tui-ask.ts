import { type AskPrOptions, type AskResult, askPr } from "../ask/service.ts";
import type { Config } from "../config.ts";
import type { Runner } from "../runner/runner.ts";
import type { StateDb } from "../state/db.ts";
import type { TriageFindingRef, TuiAskCallbacks, TuiAskReceipt } from "../tui/actions.ts";
import type { ModelStats } from "../types.ts";
import type { VcsProvider } from "../vcs/provider.ts";

const FINDING_CONTEXT_MAX = 2_000;

export interface TuiAskOptions {
  state: Pick<StateDb, "getRun" | "listOutputEvents">;
  config: Config;
  repo?: string;
  repoFor?: (repo: string) => string;
  modelOverrides?: Partial<ModelStats>;
  runner?: Runner;
  provider?: VcsProvider;
  ask?: (options: AskPrOptions) => Promise<AskResult>;
}

export function createTuiAskCallbacks(options: TuiAskOptions): TuiAskCallbacks {
  return {
    async ask({ runId, id, question, signal }) {
      const selected = selectedFinding(options.state, { runId, id });
      if (!selected) return failed("finding not found for run");
      if (!selected.run.pr) return refused("ask needs a PR");
      let repo = options.repo;
      if (!repo && options.repoFor) {
        try {
          repo = options.repoFor(selected.run.repo);
        } catch (error) {
          return failed(error instanceof Error ? error.message : "repository unavailable");
        }
      }
      const result = await (options.ask ?? askPr)({
        number: selected.run.pr,
        question,
        signal,
        config: options.config,
        ...(repo ? { repo } : {}),
        ...(options.modelOverrides ? { modelOverrides: options.modelOverrides } : {}),
        ...(options.runner ? { runner: options.runner } : {}),
        ...(options.provider ? { provider: options.provider } : {}),
        finding: boundedFinding(selected.finding),
      });
      return receipt(result);
    },
  };
}

function selectedFinding(state: TuiAskOptions["state"], ref: TriageFindingRef) {
  let after = 0;
  for (;;) {
    const page = state.listOutputEvents(ref.runId, { after, limit: 1_000 });
    for (const item of page) {
      if (item.event.type !== "finding.added") continue;
      if (item.event.finding.id !== ref.id && item.event.finding.fingerprint !== ref.id) continue;
      const run = state.getRun(item.event.run_id);
      if (!run) return undefined;
      return { run, finding: item.event.finding };
    }
    const sequence = page.at(-1)?.sequence;
    if (page.length < 1_000 || sequence === undefined || sequence <= after) return undefined;
    after = sequence;
  }
}

function boundedFinding(finding: { id: string; title: string; body: string; file: string; line: number }) {
  const value = {
    id: finding.id,
    title: finding.title,
    body: finding.body,
    file: finding.file,
    line: finding.line,
  };
  while ([...JSON.stringify(value)].length > FINDING_CONTEXT_MAX) {
    const key = (["body", "title", "file", "id"] as const).find((name) => value[name].length > 0);
    if (!key) break;
    value[key] = [...value[key]].slice(0, -1).join("");
  }
  return value;
}

function receipt(result: AskResult): TuiAskReceipt {
  return {
    status: result.status,
    ...(result.message ? { message: result.message } : {}),
    answer: result.answer,
    citations: result.citations,
    dropped_citations: result.dropped_citations,
    uncited: result.uncited,
    answer_truncated: result.answer_truncated,
    ...(result.runId ? { runId: result.runId } : {}),
    ...(result.head_sha ? { head_sha: result.head_sha } : {}),
    ...(result.base_sha ? { base_sha: result.base_sha } : {}),
    ...(result.model ? { model: result.model } : {}),
    limitations: result.limitations,
    usage: result.usage,
    ...(result.usage_detail_complete === undefined
      ? {}
      : { usage_detail_complete: result.usage_detail_complete }),
    cost_usd: result.cost_usd,
    cost_complete: result.cost_complete,
  };
}

function refused(message: string): TuiAskReceipt {
  return { ...failed(message), status: "refused" };
}

function failed(message: string): TuiAskReceipt {
  return {
    status: "failed",
    message,
    answer: "",
    citations: [],
    dropped_citations: 0,
    uncited: true,
    answer_truncated: false,
    limitations: [message],
    usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    cost_usd: 0,
    cost_complete: false,
  };
}
