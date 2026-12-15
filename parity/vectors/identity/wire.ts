import { writeFile } from "node:fs/promises";
import { CACHE_FAILURE_CAUSES, CACHE_FAILURE_PHASES, isCacheFailure } from "../../../src/types.ts";
import type * as T from "../../../src/types.ts";

const usage = { input: 10, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6, first_turn_cache_read: 2 };
const attempt = { ordinal: 1, purpose: "initial", outcome: "success", usage, usage_complete: true, usage_detail_complete: false,
  session_id: null, application_prompt: { bytes: 12, sha256: "a".repeat(64) }, first_step_usage: usage,
  tool_evidence: [{name:"read_file",status:"completed",input_bytes:1,input_sha256:"b".repeat(64),input:{path:"a.ts"},input_omitted:false,input_truncated:false}],
  tool_evidence_truncated: false, backend:"direct",endpoint:"local",provider:"provider",billing:"api",fallback_from:"primary",cost_reported:0,
  variant_ignored:false,effective_effort:"medium",variant_downgraded:false,
} satisfies T.ReviewerAttemptProvenance;
const location = { file:"a.ts",ranges:[{start:1,end:1}],ranges_truncated:false,owned_added:[{start:2,end:3}],owned_added_truncated:true } satisfies T.ReviewerTaskLocation;
const provenance = { location, attempts:[attempt,{ordinal:2,purpose:"format_repair",outcome:"timeout",usage_complete:false}] } satisfies T.ReviewerTaskProvenance;
const risk = { file:"a.ts",symbol:"f",fan_in:-1,flows:["x"],has_test:"unknown",priority:"high" } satisfies T.RiskEntry;
const evidence = { status:"partial",symbols:1,sites:2,bytes:3,truncated:4,missing:5 } satisfies T.ReviewerEvidenceStats;
const samples = { correctness:2,guidelines:1,security:3,maintainability:1 } satisfies T.ReviewerSamples;
const readTargets = { caller:1,other_changed:2,chunk:3,unrelated:4,unknown:5 } satisfies Record<T.ReviewerReadTarget,number>;
const instance = { reviewer:"correctness",chunk:0,sample:1,kind:"file-level",chunk_id:"chunk",task_id:"task",tokens_est:42,cached_input_tokens:0,usage,
  usage_complete:true,usage_detail_complete:false,cache_read_complete:true,session_id:"session",model:"m",variant:"high",classification:"source",classification_mix:["source","test"],
  provenance,evidence,redundant_searches:2,read_targets:readTargets,read_targets_incomplete:false,timed_out:false,finalized_after_cap:true,
  variant_ignored:true,effective_effort:"low",variant_downgraded:true,backend:"direct",endpoint:"x",provider:"openai",billing:"subscription",fallback_from:"y",cost_reported:1.25,
} satisfies T.ReviewerInstanceStats;
const finding = { id:"id",source:"correctness",kind:"bug",severity:"high",file:"a.ts",line:1,end_line:2,rule_id:"yaml:**#x",title:"title",body:"body",suggestion:"safe",suggestion_base:"old",confidence:0.8,fingerprint:"digit",custom_agent_name:"custom",verdict:"n/a",seen_in:{count:1,total:2},verifier_reason:"reason" } satisfies T.Finding;
const entry = {path:"a.ts",mode:"100644",oid:"oid",deleted:false} satisfies T.RecordedInputEntry;
const snapshot = {version:1,patch:"diff",entries:[entry,{path:"b.ts",deleted:true}],digest:"digest"} satisfies T.RecordedInputSnapshot;
const hunk = {file:"a.ts",text:"@@\n+a",new_start:1,new_lines:1,added_lines:[1]} satisfies T.DiffHunk;
const failures = CACHE_FAILURE_PHASES.flatMap(phase=>CACHE_FAILURE_CAUSES.map(cause=>({phase,cause})));
if (!failures.every(isCacheFailure)) throw new Error("Reference rejected cache literal");
const cache = { status:"partial",reason:null,reused:2,total:3,miss_components:{chunk:1},rejections:{bad:1},written:1,rejected:0,failure:failures[0]! } satisfies T.CacheSummary;
const check = { tool:"biome",status:"failed",detail:"message",findings_n:3 } satisfies T.StaticCheckStat;
const models = { correctness:"a", correctness_tests:"b", guidelines:"c", security:"d", maintainability:"e", verifier:"f", classifier:"g", gate:"h", ask:"i" } satisfies T.ModelStats;
const skipped = { security:1 } satisfies T.ReviewerSkippedStats;
const values = {
  Severity: ["critical","high","medium","low"] satisfies T.Severity[],
  Reviewer: ["correctness","guidelines","security","maintainability"] satisfies T.Reviewer[],
  ReviewerSamples: [samples,{correctness:1,guidelines:1,security:1}],
  FindingSource: ["static","risk","correctness","guidelines","security","maintainability"] satisfies T.FindingSource[],
  FindingKind: ["bug","rule-violation","test-gap","security","lint"] satisfies T.FindingKind[],
  Verdict: ["real","false","unsure","n/a"] satisfies T.Verdict[],
  Outcome: ["open","accepted","fixed","rejected","instruction","question"] satisfies T.Outcome[],
  RunMode: ["pr","branch","staged","scan","commit","ask"] satisfies T.RunMode[],
  TaskCounts: [{planned:10,completed:9,successful:8,failed:1}] satisfies T.TaskCounts[],
  EffectiveProfile: [{ name:"deep",source:"cli",reason:"explicit",reviewers:["security"],samples,samples_explicit:false,chunk_max_files:3,chunk_max_lines:4,max_tool_reads:0,max_tool_reads_explicit:true,verifier_effort:"medium",correctness_model:"correctness_tests",verify:false,review_tests:"full",max_parallel:5,task_timeout_ms:samples,max_turns:{security:3} }] satisfies T.EffectiveProfile[],
  ReviewerTaskLocation: [location], ReviewerAttemptProvenance: provenance.attempts, ReviewerTaskProvenance: [provenance,{}],
  ReviewerEvidenceStats: [evidence], ReviewerReadTarget: Object.keys(readTargets), ReviewerInstanceStats: [instance], ReviewerSkippedStats: [skipped],
  StaticCheckStat: [check], ModelStage: Object.keys(models), ModelStats: [models],
  Finding: [finding, { id:"minimal",source:"risk",kind:"test-gap",severity:"low",file:"b.ts",line:2,title:"title",body:"body",confidence:0,verdict:"unsure" }] satisfies T.Finding[],
  LearningKind: ["exception","rule","preference"] satisfies T.LearningKind[], LearningScope: ["file","path","rule","repo"] satisfies T.LearningScope[],
  Learning: [{id:"L",kind:"rule",scope:"repo",pattern:"**",rule_id:"yaml:**#x",aliases:[],statement:"statement",source:{pr:1,thread:"x",author:"anon",origin:"tui"},hits:0,last_hit:null,created:"2020-01-01"}] satisfies T.Learning[],
  RiskEntry: [risk], RiskReport: [{entries:[risk],summary:"summary",status:"partial",notes:[]}] satisfies T.RiskReport[],
  DiffHunk: [hunk], RecordedInputEntry: snapshot.entries, RecordedInputSnapshot: [snapshot],
  ReviewInput: [{repo:"owner/name",cwd:"/repo",mode:"pr",pr:1,base_sha:"a",head_sha:"b",hunks:[hunk],changed_files:["a.ts"],author_instructions:"note",source_snapshot:snapshot}] satisfies T.ReviewInput[],
  MatchedRule: [{rule_id:"yaml:**#x",path:"**",instructions:"test",source:"/repo/.revu.yaml",docs:[{path:"README.md",text:"docs"}]}] satisfies T.MatchedRule[],
  CacheFailure: failures, CacheSummary: [cache], CacheAccounting: [{cache,tasks_reused:1,tasks_total:2}] satisfies T.CacheAccounting[],
  RunStats: [{id:"run",repo:"owner/name",pr:2,mode:"pr",started_at:"start",finished_at:"finish",tokens_est:23,cached_input_tokens:2,findings_n:1,profile:"deep",chunks:4,chunks_reused:0,cache,tasks_reused:1,tasks_total:2,prefix_cache_hits:0,prefix_cache_measured:0,samples:1,instances:[instance],skipped,models,verifier_reused:5,fix_checks:2,dropped_low:1,inline_overflow:0,timed_out:0,finalized_after_cap:1,static_checks:[check]}] satisfies T.RunStats[],
};
await writeFile(new URL("./wire.json",import.meta.url),JSON.stringify(values,null,2)+"\n");
