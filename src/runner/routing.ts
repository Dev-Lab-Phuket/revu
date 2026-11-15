import type { Config } from "../config.ts";
import { effectiveReviewIgnore } from "../input/selection.ts";
import { type ToolPolicyInput, normalizeToolPolicy } from "../tools/policy.ts";
import type { CodexExecutionContext } from "./codex-route.ts";
import { DirectRunner, defaultDirectRunnerOptions } from "./direct.ts";

export function createRunner(
  config: Config,
  tools?: ToolPolicyInput,
  warn?: (message: string) => void,
  context: CodexExecutionContext = { kind: "owner-local" },
): DirectRunner {
  const policy = tools ?? { ignore: effectiveReviewIgnore({ reviewIgnore: config.review.ignore }) };
  return new DirectRunner({
    ...defaultDirectRunnerOptions(config, normalizeToolPolicy(policy, warn)),
    context,
  });
}
