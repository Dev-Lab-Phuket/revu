import { parseCommand } from "../feedback/commands.ts";
import { isRevuAuthored } from "../feedback/trust.ts";
import type { WebhookDeliveryInput } from "./types.ts";

export interface WebhookRepositoryIdentity {
  /** Canonical GitHub owner/repo resolved at startup, not a local checkout path. */
  repo: string;
  /** Host configuration binding; never inferred from filtered identity position. */
  path?: string;
  installationId: number | string | null;
  expectedBotLogin?: string;
}
export interface KnownWebhookComment {
  repo: string;
  pr: number;
  comment_id: string;
}
export interface WebhookIntakeInput {
  event: string;
  payload: unknown;
  deliveryId: string;
  receivedAt: string;
  repositories: readonly WebhookRepositoryIdentity[];
  knownComments?: readonly KnownWebhookComment[];
}
export type WebhookIntakeDecision =
  | { kind: "ping" }
  | { kind: "ignored" }
  | { kind: "cancel"; repo: string; pr: number; comment_id: string }
  | { kind: "accepted"; delivery: WebhookDeliveryInput };

type RecordValue = Record<string, unknown>;
function record(value: unknown): RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as RecordValue) : {};
}
function positiveId(value: unknown): string | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
  return typeof value === "string" && /^[1-9]\d*$/.test(value) ? value : undefined;
}
function validTime(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

/** Pure post-authentication intake. Accepted candidates still require live worker authorization.
 * No persistence, GitHub reads/writes, command-host callbacks or execution are reachable here.
 */
export function decideWebhookIntake(input: WebhookIntakeInput): WebhookIntakeDecision {
  const ignored: WebhookIntakeDecision = { kind: "ignored" };
  if (input.event === "ping") return { kind: "ping" };
  if (input.event !== "issue_comment") return ignored;
  const payload = record(input.payload);
  if (payload.action !== "created" && payload.action !== "deleted") return ignored;
  const repository = record(payload.repository);
  if (typeof repository.full_name !== "string") return ignored;
  const identity = input.repositories.find(
    (entry) => entry.repo.toLowerCase() === repository.full_name?.toString().toLowerCase(),
  );
  if (!identity) return ignored;
  const cachedInstallation = positiveId(identity.installationId);
  if (!cachedInstallation || positiveId(record(payload.installation).id) !== cachedInstallation)
    return ignored;
  const issue = record(payload.issue);
  if (!issue.pull_request || typeof issue.pull_request !== "object") return ignored;
  if (typeof issue.number !== "number" || !Number.isSafeInteger(issue.number) || issue.number <= 0)
    return ignored;
  const pr = issue.number;
  const comment = record(payload.comment);
  const commentId = positiveId(comment.id);
  if (!commentId) return ignored;
  if (payload.action === "deleted") {
    const known = input.knownComments?.some(
      (entry) =>
        entry.repo.toLowerCase() === identity.repo.toLowerCase() &&
        entry.pr === pr &&
        entry.comment_id === commentId,
    );
    return known ? { kind: "cancel", repo: identity.repo, pr, comment_id: commentId } : ignored;
  }
  const user = record(comment.user);
  if (
    typeof user.login !== "string" ||
    !user.login.trim() ||
    typeof user.type !== "string" ||
    typeof comment.body !== "string"
  )
    return ignored;
  if (
    user.type.toLowerCase() === "bot" ||
    comment.performed_via_github_app ||
    isRevuAuthored({ author: user.login, body: comment.body }, identity.expectedBotLogin)
  )
    return ignored;
  const parsed = parseCommand(comment.body);
  if (!parsed || !validTime(comment.created_at) || !validTime(input.receivedAt) || !input.deliveryId)
    return ignored;
  return {
    kind: "accepted",
    delivery: {
      delivery_id: input.deliveryId,
      event: input.event,
      repo: identity.repo,
      pr,
      comment_id: commentId,
      actor: user.login,
      body_digest: parsed.digest,
      command: parsed.command,
      created_at: comment.created_at,
      received_at: input.receivedAt,
    },
  };
}
