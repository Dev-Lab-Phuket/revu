import { pathToFileURL } from "node:url";
import { fixtureJson } from "../fixture-json.ts";

const reference = process.argv[2];
if (!reference) throw new Error("Expected a pinned reference checkout path");
globalThis.fetch = async () => { throw new Error("Unexpected network call"); };
const { parseStaticOutput, parseCheckRunAnnotations } = await import(pathToFileURL(`${reference}/src/stages/static/parsers.ts`).href);
const { projectStaticChecks } = await import(pathToFileURL(`${reference}/src/stages/static.ts`).href);
const cwd = "/fixture/worktree";
const inputs = {
    "eslint-json": [{filePath: `${cwd}/src/example.ts`, messages: [{line:2,endLine:3,ruleId:"example",message:"ESLint",severity:2}]}],
    "biome-json": {diagnostics:[{location:{path:"src/example.ts",span:{startLine:2,endLine:3}},category:"example",description:"Biome",severity:"warning"}]},
    "rubocop-json": {files:[{path:"src/example.rb",offenses:[{location:{line:2,last_line:3},cop_name:"example",message:"RuboCop",severity:"fatal"}]}]},
    sarif: {runs:[{results:[{ruleId:"example",level:"note",message:{text:"SARIF"},locations:[{physicalLocation:{artifactLocation:{uri:`file://${cwd}/src/example%20file.ts`},region:{startLine:2,endLine:3}}}]}]}]},
};
const formats = Object.entries(inputs).map(([format,input]) => ({format, input, findings:parseStaticOutput(format,format,JSON.stringify(input),cwd)}));
const annotations = [{path:"src/example.ts",start_line:4,end_line:5,annotation_level:"failure",message:"CI diagnostic"},{path:"../escape",start_line:1}];
const coverage = Array.from({length:103}, (_, i) => ({tool:`tool-${i}`,status:"skipped",detail:`detail-${i}`,findings:[],...(i % 2 === 0 ? {builtin:true} : {})}));
const summarize = (rows: Array<{tool:string}>) => ({ length: rows.length, first: rows[0], last: rows.at(-1) });
console.log(fixtureJson({cwd, formats, annotations, annotationFindings:parseCheckRunAnnotations("check",annotations,cwd), coverageAtCap: summarize(projectStaticChecks(coverage.slice(0,100))), coverageAboveCap:summarize(projectStaticChecks(coverage))},
    ["/formats/*", "/annotations", "/annotationFindings"], ["/coverageAtCap", "/coverageAboveCap"]));
