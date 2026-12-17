import { pathToFileURL } from "node:url";
import { fixtureJson } from "../fixture-json.ts";

const reference = process.argv[2];
if (!reference) throw new Error("Expected a pinned reference checkout path");
globalThis.fetch = async () => { throw new Error("Unexpected network call"); };
const { selectOpenThreadFindings } = await import(pathToFileURL(`${reference}/src/feedback/finding.ts`).href);
const fps = ["a", "b", "c", "d"].map((s) => s.repeat(40));
const body = `Exercise the first line\nExplanation\n\n<!-- revu-agent-prompt:v1 -->\n<details>\n<summary>Prompt for AI agents</summary>\n\n\`\`\`text\nThis is an agent prompt\n\`\`\`\n</details>\n\n<!-- revu:${fps[0]} -->`;
const open = fps.map((fingerprint) => ({ fingerprint, comment_id: "original", severity: "medium", file: "src/main.rs", line: 42, rule_id: "rule-example" }));
const threads = [
    { fingerprint: fps[2], resolved: true, comments: [{body: "resolved"}] },
    { fingerprint: fps[0], resolved: false, comments: [{body}] },
    { fingerprint: fps[1], resolved: false, comments: [] },
    { resolved: false, comments: [{body: "unmatched"}] },
];
console.log(fixtureJson({ body, expected: selectOpenThreadFindings(open, threads) }, ["/expected/*"]));
