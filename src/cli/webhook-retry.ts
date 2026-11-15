import { StateDb } from "../state/db.ts";

/** Re-arm delivery only. Command execution and webhook status are never reset. */
export async function runWebhookRetry(
  repo: string,
  pr: string,
  commentId: string,
  options: { state?: StateDb; stdout?: (line: string) => void } = {},
): Promise<number> {
  if (
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_.-]{1,100}$/.test(repo) ||
    [".", ".."].includes(repo.split("/")[1] ?? "") ||
    !/^[1-9]\d*$/.test(pr) ||
    !Number.isSafeInteger(Number(pr)) ||
    !/^[1-9]\d*$/.test(commentId)
  ) {
    (options.stdout ?? console.error)("usage: revu webhook retry <owner/repo> <pr> <comment-id>");
    return 1;
  }
  const state = options.state ?? (await StateDb.open());
  try {
    const key = { repo, pr: Number(pr), comment_id: commentId };
    const receipt = state.getPrCommand(key);
    if (receipt?.status === "claimed" || state.hasRunningWebhook(key)) {
      (options.stdout ?? console.error)("receipt is in progress");
      return 1;
    }
    if (!receipt || !state.retryPrCommandDelivery(key)) {
      const current = state.getPrCommand(key);
      (options.stdout ?? console.error)(
        current?.status === "claimed" || current?.delivery_owner || state.hasRunningWebhook(key)
          ? "receipt is in progress"
          : "terminal receipt not found",
      );
      return 1;
    }
    (options.stdout ?? console.log)("Receipt delivery re-armed; command will not rerun.");
    return 0;
  } finally {
    if (!options.state) state.close();
  }
}
