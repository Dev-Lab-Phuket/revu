import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fixtureJson } from "../fixture-json.ts";

const reference = process.argv[2];
if (!reference) throw new Error("Expected a pinned reference checkout path");
globalThis.fetch = async () => { throw new Error("Unexpected network call"); };
const load = (name: string) => import(pathToFileURL(`${reference}/src/stages/${name}.ts`).href);
const [{ filterFindings }, { verifyTaskId }] = await Promise.all([load("filter"), load("verify")]);
const cwd = await mkdtemp(join(tmpdir(), "revu-placement-"));
try {
    await writeFile(join(cwd, "example.ts"), "export const unsure = 1;\nexport const outside = 2;\n");
    const finding = (id: string, line: number, verdict: string, severity: string) => ({ id, file: "example.ts", line, source:"correctness",kind:"bug",title:id,body:id,confidence:0.8,verdict,severity });
    const result = await filterFindings({ repoKey:"fixture/revu",cwd,findings:[finding("unsure",1,"unsure","low"),finding("outside",2,"real","medium")],posted:new Set(),inDiff:(f:{line:number}) => f.line===1,nitpicks:true });
    const pick = (rows: Array<{id:string;fingerprint:string;verdict:string}>) => rows.map(({id,fingerprint,verdict}) => ({id,fingerprint,verdict}));
    const batches = [["finding-b","finding-a"],["a","b","c","d","e"],["f"]];
    console.log(fixtureJson({nitpicks:pick(result.nitpicks),outside:pick(result.outsideDiff),batches:batches.map((ids)=>({ids,taskId:verifyTaskId("fixture/model",ids)}))}, ["/nitpicks", "/outside", "/batches/*"]));
} finally { await rm(cwd,{recursive:true,force:true}); }
