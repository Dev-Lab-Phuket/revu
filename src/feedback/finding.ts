import type { FeedbackState } from "../state/db.ts";
import type { Finding } from "../types.ts";
import { type ReviewThread, stripAgentPrompt } from "../vcs/provider.ts";

const marker = /<!--\s*revu:(?:[0-9a-f]{40}|summary|ack|still-present:[0-9a-f]{40})\s*-->/i;

export function findingFromThread(thread: ReviewThread, state: FeedbackState): Finding {
  const body =
    stripAgentPrompt(thread.comments[0]?.body ?? "")
      .replace(marker, "")
      .trim() || "review feedback";
  return {
    id: thread.fingerprint ?? state.comment_id,
    fingerprint: thread.fingerprint ?? state.comment_id,
    source: "correctness",
    kind: state.rule_id ? "rule-violation" : "bug",
    severity: state.severity,
    file: state.file,
    line: state.line,
    ...(state.rule_id ? { rule_id: state.rule_id } : {}),
    title: body.split("\n")[0]?.slice(0, 80) || "review feedback",
    body,
    confidence: 1,
    verdict: "real",
  };
}

export function selectOpenThreadFindings(open: FeedbackState[], threads: ReviewThread[]): Finding[] {
  const byFingerprint = new Map<string, ReviewThread>();
  for (const thread of threads)
    if (thread.fingerprint && !thread.resolved) byFingerprint.set(thread.fingerprint, thread);
  return open.flatMap((state) => {
    const thread = byFingerprint.get(state.fingerprint);
    return thread ? [findingFromThread(thread, state)] : [];
  });
}
