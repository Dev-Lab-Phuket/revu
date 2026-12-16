import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { planCapText } from "../../../src/cli/local.ts";

export async function capturePlanCaps() {
  // These are the fields read by planCapText and effectiveToolReadBudget.
  const render = planCapText as (input: unknown, chunks: unknown[], profile: unknown, classifications: unknown) => string;
  const file = "src/example.rs";
  const input = { changed_files: [file] };
  const chunk = { chunk: { files: [file] } };
  const profile = { name: "standard", reviewers: ["correctness", "security"], max_tool_reads: 40 };
  const vectors = {
    source: render(input, [chunk], profile, {}),
    docs: render(input, [chunk], profile, { [file]: "docs" }),
    mixed: render(input, [chunk], { ...profile, max_turns: { correctness: 3 } }, {}),
    explicit: render(input, [chunk], { ...profile, max_turns: { correctness: 3, security: 3 }, task_timeout_ms: { correctness: 1250, security: 1250 } }, {}),
    empty: render(input, [], profile, {}),
  };
  await writeFile(join(import.meta.dir, "plan-cap.json"), `${JSON.stringify(vectors)}\n`);
}
