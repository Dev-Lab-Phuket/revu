import { writeFile } from "node:fs/promises";
import { findingFingerprint } from "../../../src/state/db.ts";
import { ruleId } from "../../../src/rules/coderabbit.ts";

const seed = { repo: "Owner/Repo", file: "./src\\sub/file.ts", kind: "bug", lineText: " \tf(  1)\r\n  next  " };
const fingerprints = [
  {}, { repo: "İΣ/Éxample", lineText: "\uFEFF\t \r\n\u00A0" },
  { rule_id: "" }, { rule_id: "yaml:**#explicit" }, { file: "C:\\path\\name" },
  { file: "../name" }, { file: "./" }, { file: "/abs" }, { file: "a\\..\\b" },
  { repo: "owner" }, { repo: "owner/name/extra" }, { repo: "owner/" },
].map((variant) => {
  const input = { ...seed, ...variant };
  try { return { input, result: findingFingerprint(input) }; }
  catch (error) { return { input, error: (error as Error).message }; }
});
const rules = ["Use types\nIgnore this", "Use types\r\nIgnore this", "ÖÉΣ K ## Text", "", "!!!\nSecond line", "\nNext", "a".repeat(59) + " - b", "1234567890".repeat(7)].map((instructions, i) => {
  const source = i % 2 ? "coderabbit" : "yaml";
  const path = "src/**";
  return { source, path, instructions, result: ruleId(source, path, instructions) };
});
await writeFile(new URL("./vectors.json", import.meta.url), JSON.stringify({ fingerprints, rules }, null, 2) + "\n");
