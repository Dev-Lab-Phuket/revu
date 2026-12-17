import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { fixtureJson } from "../fixture-json.ts";

const reference = process.argv[2];
if (!reference) throw new Error("Expected a pinned reference checkout path");
globalThis.fetch = async () => { throw new Error("Unexpected network call"); };
const { gateFiles, gatePrompt, gatePromptHash, runGate } = await import(pathToFileURL(`${reference}/src/stages/gate.ts`).href);
const repo = "fixture/revu";
const model = "fixture/model";
const signature = "gate-fixture-v1";
const path = "src/café.ts";
const hunks = [{ file: path, text: "@@ -1 +1 @@\n-before\n+after é", added_lines: [1] }];
const blob = "a".repeat(40);
const files = gateFiles({ paths: [path], hunks, classifications: { [path]: "source" }, blobs: new Map([[path, blob]]), risk: [], rules: new Map([[path, [{ rule_id: "no-plain" }]]]) });
const promptHash = gatePromptHash(await gatePrompt(), signature);
const taskId = `gate:${createHash("sha256").update(JSON.stringify(["gate-batch-v1", repo, model, promptHash, 0, files.map((file: { path: string; blob_id: string; diff_hash: string }) => [file.path, file.blob_id ?? null, file.diff_hash])])).digest("hex")}`;
let rendered = "";
const result = await runGate({ mode: "on", profile: "standard", repo, model, cwd: reference, files, engineSignature: signature, store: { lookupGateVerdict: () => null, upsertGateVerdict: () => {} }, runner: { run: async ({ prompt }: {prompt: string}) => {
    rendered = prompt;
    return { text: JSON.stringify([{ path, treatment: "light", reason: "local change" }]), usage: { input: 2, output: 3, cache_read: 0, cache_write: 0, reasoning: 0, turns: 1 } };
} } });
const { decided_at: _, ...verdict } = result.verdicts[0];
console.log(fixtureJson({ signature, repo, model, verdict, taskId, payload: JSON.parse(rendered.slice(rendered.lastIndexOf("\n\n") + 2)), usage: result.usage }, ["/payload", "/usage"]));
