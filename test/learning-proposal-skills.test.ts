import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

test("portable skills distinguish evidence, permission and posted feedback without weakening loop policies", async () => {
  const read = (name: string) => readFile(new URL(`../skills/${name}/SKILL.md`, import.meta.url), "utf8");
  const feedback = await read("revu-feedback");
  for (const phrase of [
    "revu learnings propose <run-id> <finding-id>",
    "--evidence",
    "--statement",
    "revu learnings apply <proposal-file>",
    "--confirm <digest>",
    "prior explicit task authorization counts",
    "Otherwise show the proposal and ask",
    "unresolved question/dispute",
    "not cryptographic authorization",
    "Never edit YAML/DB directly",
    "Posted PR findings use the existing authorized human-thread feedback path",
    "no model, GitHub or Hindsight calls",
    "Pending/conflict/failed",
  ])
    expect(feedback).toContain(phrase);
  for (const name of ["revu-review", "revu-loop"]) {
    const skill = await read(name);
    expect(skill).toContain("../revu-feedback/SKILL.md");
    expect(skill).toContain("unresolved dispute is not a rejection");
    expect(skill).toContain("Do not add --force");
  }
  const loop = await read("revu-loop");
  expect(loop).toContain("Never exceed 3");
  expect(loop).toContain("only unsure/disputed findings, repeated findings or no progress");
  expect(loop).toContain("No automatic commit or push");
});
