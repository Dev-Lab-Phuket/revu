import type { CommandExecutorOptions } from "../feedback/command-executor.ts";
import { removeCommandEyes } from "../feedback/command-reactions.ts";
import type { StateDb } from "../state/db.ts";
import { isSilentRetirement } from "./lifecycle.ts";
import type { WebhookDelivery } from "./types.ts";
import type { WebhookWorkContext } from "./worker.ts";

/** Persist silent retirement before remote cleanup; maintenance resumes interrupted removal. */
export async function retireWebhookCommand(
  options: Pick<CommandExecutorOptions, "vcs" | "expectedBotLogin" | "now"> & { state: StateDb },
  delivery: WebhookDelivery,
  context: WebhookWorkContext,
  status: "cancelled" | "untrusted" | "expired",
  now: number,
): Promise<void> {
  if (!context.owns()) return;
  const timestamp = new Date(now).toISOString();
  if (
    !options.state.transitionWebhookDelivery({
      delivery_id: delivery.delivery_id,
      claim_generation: delivery.claim_generation,
      claim_lane: delivery.claim_lane,
      owner: context.owner,
      status,
      now: timestamp,
    })
  )
    throw new Error("Webhook retirement transition rejected");
  // The lifecycle CAS may delegate to an existing poll receipt instead of retiring.
  const settled = options.state.getWebhookDelivery(delivery.delivery_id);
  if (!settled || !isSilentRetirement(settled.status)) return;
  await removeCommandEyes(
    { ...options, post: true, ref: { repo: delivery.repo, number: delivery.pr } },
    delivery.comment_id,
    context.owns,
  );
}
