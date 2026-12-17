import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fixtureJson } from "../fixture-json.ts";

const reference = process.argv[2];
if (!reference) throw new Error("Expected a pinned reference checkout path");
globalThis.fetch = async () => { throw new Error("Unexpected network call"); };
const { runBuiltinStaticChecks } = await import(pathToFileURL(`${reference}/src/stages/static/builtin.ts`).href);
const cwd = await mkdtemp(join(tmpdir(), "revu-builtin-fixture-"));
try {
    const config = {"bad.json": '{\n  "a":\n', "bad.yaml": "root: [\n", "bad.toml": "[section]\na = [\n"};
    await Promise.all(Object.entries(config).map(([file,text]) => writeFile(join(cwd,file),text)));
    const token = "ghp_" + "0123456789abcdefghijklmnopqrstuvwxyz";
    const hunks = [{file:"src/example.ts",text:`@@ -1 +1,2 @@\n const old = '${token}';\n+const added = '${token}';`,new_start:1,new_lines:2,added_lines:[2]}];
    const results = await runBuiltinStaticChecks({cwd,changed_files:Object.keys(config),hunks});
    for (const row of results) for (const finding of row.findings) delete finding.id;
    const findings = results[0].findings.map(row => `      ${JSON.stringify(row)}`).join(",\n");
    const syntax = JSON.stringify(results[0]).replace(/"findings":\[.*\]}$/, `"findings":[\n${findings}\n    ]}`);
    console.log(fixtureJson({config,results}, ["/config", "/results/*"]).replace(JSON.stringify(results[0]), () => syntax));
} finally { await rm(cwd,{recursive:true,force:true}); }
