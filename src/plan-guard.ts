import { type DocumentationContributor, documentationInventoryTaskCount } from "./stages/documentation.ts";
import { VERIFY_BATCH_SIZE } from "./stages/verify.ts";

/** Optional work cannot displace mandatory review admission. Reconcile after reconstruction. */
export function optionalEquivalenceReservation(verify: boolean, required: number, maximum: number): number {
  return verify ? Math.min(4, Math.max(0, maximum - required)) : 0;
}

export function postReviewRunCount(input: {
  verify: boolean;
  freshReviewRuns: number;
  findings: number;
  contributors?: readonly DocumentationContributor[];
  walkthrough?: boolean;
  equivalenceRequests?: number;
}): number {
  const walkthrough =
    (input.walkthrough ? 1 : 0) +
    (input.verify ? Math.min(4, Math.max(0, input.equivalenceRequests ?? 0)) : 0);
  if (input.freshReviewRuns === 0) return walkthrough;
  if (!input.verify) return walkthrough;
  if (!input.contributors) return 2 + walkthrough;
  return (
    documentationInventoryTaskCount(input.contributors) +
    Math.ceil(input.findings / VERIFY_BATCH_SIZE) +
    walkthrough
  );
}
