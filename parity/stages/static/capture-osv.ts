import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fixtureJson } from "../fixture-json.ts";

const reference = process.argv[2];
if (!reference) throw new Error("Expected a pinned reference checkout path");
globalThis.fetch = async () => { throw new Error("Unexpected network call"); };
const { runOsvLockfileCheck } = await import(pathToFileURL(`${reference}/src/stages/static/osv.ts`).href);
const cwd = await mkdtemp(join(tmpdir(), "revu-osv-fixture-"));
try {
    const lock = { lockfileVersion: 3, packages: {
        "": {name:"fixture"},
        "node_modules/chosen": {version:"1.2.3",resolved:"https://registry.npmjs.org/chosen/-/chosen-1.2.3.tgz"},
        "node_modules/other": {version:"3.2.1",resolved:"https://registry.npmjs.org/other/-/other-3.2.1.tgz"},
    }};
    const text = JSON.stringify(lock, null, 2).replace(/"": \{\n      "name": "fixture"\n    \}/, '"": { "name": "fixture" }');
    await writeFile(join(cwd, "package-lock.json"), text);
    let query: unknown;
    const result = await runOsvLockfileCheck({cwd,changed_files:["package-lock.json"],hunks:[]},["chosen"],{transport: async (url:string, request:RequestInit) => {
        if (url.endsWith("/v1/querybatch")) {
            query = JSON.parse(String(request.body));
            return Response.json({results:[{vulns:[{id:"OSV-1"}]}]});
        }
        if (url.endsWith("/v1/vulns/OSV-1")) return Response.json({id:"OSV-1"});
        throw new Error("Unexpected OSV fixture request");
    }});
    if (result.status !== "ok" || result.findings.length !== 1) throw new Error("Bad fixture outcome");
    const {id: _, ...finding} = result.findings[0];
    console.log(fixtureJson({query,finding}, ["/query", "/finding"]));
} finally {
    await rm(cwd,{recursive:true,force:true});
}
