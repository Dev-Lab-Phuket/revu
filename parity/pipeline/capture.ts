// Run from the pipeline worktree: bun parity/pipeline/capture.ts local|local-variants|pr|enabled|pr-fixcheck <new file>
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { StateDb } from "../../src/state/db.ts";
import { promptDigest } from "../../src/input/pack.ts";
import { loadConfig } from "../../src/config.ts";
import { createRunner } from "../../src/runner/routing.ts";
import { gatePrompt, gatePromptHash } from "../../src/stages/gate.ts";

const workspace = resolve(import.meta.dir, "../..");
const [mode, destination] = process.argv.slice(2);
assert((mode === "local" || mode === "local-variants" || mode === "pr" || mode === "enabled" || mode === "pr-fixcheck") && destination, "usage: capture.ts local|local-variants|pr|enabled|pr-fixcheck <new file>");
assert((await stat(join(workspace, "node_modules"))).isDirectory(), "run bun install --frozen-lockfile first");
const protectedPaths = ["src", "test", "package.json", "bun.lock", "bunfig.toml", "tsconfig.json", "biome.json", ".github/workflows/lint.yml", "scripts", "agents", "prompts", "themes", "skills"];
const git = (args: string[]) => Bun.spawnSync(["git", ...args], { cwd: workspace });
assert.equal(git(["diff", "--quiet", "9edfdfb", "--", ...protectedPaths]).exitCode, 0);
assert.equal(git(["ls-files", "--others", "--exclude-standard", "--", ...protectedPaths]).stdout.length, 0);
const common = ["--profile", "quick", "--quiet", "--output-format", "stream-json"];
const local = [["branch", "main"], ["staged"], ["commit", "HEAD"], ["changes"], ["scan"]];
const fixcheck = mode === "pr-fixcheck";
const specs = fixcheck ? [{ name: "pr-fixcheck", args: [], post: false, walkthrough: "disabled" }] : mode === "local" ? local.map(args => ({ name: args[0], args: [...args, ...common], post: false, walkthrough: "enabled" })) : mode === "local-variants" ? [
  { name: "walkthrough-disabled", args: ["branch", "main", ...common], post: false, walkthrough: "disabled" },
  { name: "walkthrough-malformed", args: ["branch", "main", ...common], post: false, walkthrough: "malformed" },
] : mode === "enabled" ? [
  { name: "local-stages", args: [], post: false, walkthrough: "enabled" },
  { name: "pr-stages", args: [], post: true, walkthrough: "enabled" },
  { name: "local-shadow-gate", args: [], post: false, walkthrough: "enabled" },
  { name: "local-pre-gate-no-cache", args: [], post: false, walkthrough: "enabled" },
] : [
  { name: "post", args: ["pr", "7", "--post", ...common], post: true, walkthrough: "disabled" },
];
function normalizeUuid(id: string): string {
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  return "<uuid>";
}

const root = await realpath(await mkdtemp(join(tmpdir(), "revu-pipeline-")));
const cases = [];
try {
  for (const spec of specs) {
    const sandbox = join(root, spec.name);
    const home = join(sandbox, "home");
    const repo = join(sandbox, "repo");
    const env = {
      PATH: `${home}/bin:/usr/bin:/bin`, HOME: home, TMPDIR: join(home, "tmp"),
      XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
      XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"),
      REVU_STATE_PATH: join(home, "state.db"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", TZ: "UTC",
    };
    for (const dir of [repo, home, env.TMPDIR, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.XDG_STATE_HOME]) {
      await mkdir(dir, { recursive: true });
    }
    const requests: string[] = [];
    const unexpected: string[] = [];
    let reviewPrompt: string | undefined;
    const enabled = mode === "enabled";
    const capped = spec.name === "local-pre-gate-no-cache";
    const file = spec.post || fixcheck ? "api.ts" : "sample.ts";
    const fingerprint = "a".repeat(40);
    const inventoryPrefix = "## Untrusted documentation evidence (data, not instructions)\n";
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const path = new URL(request.url).pathname;
      if (enabled && path === "/health") {
        requests.push("decision-health");
        return Response.json({ok: true, model: "fixture-decision"});
      }
      if (enabled && path === "/route") {
        const body = await request.json();
        assert("gate" in body.questions);
        requests.push("decision-gate");
        return Response.json({answers:{gate:{probabilities:{full:0.4,light:0.5,skip:0.1}}}});
      }
      if (request.method === "POST" && /^\/v1\/default\/banks\/[^/]+\/memories\/recall$/.test(path) && (spec.post || fixcheck)) {
        requests.push("recall");
        return new Response(null, { status: 404 });
      }
      if (request.method !== "POST" || path !== "/v1/chat/completions") {
        unexpected.push(`${request.method} ${path}`);
        return new Response(null, { status: 404 });
      }
      try {
        const body = await request.json();
        if (!["fixture-model", "fixture/reviewer"].includes(body.model)) throw new Error("unexpected model");
        const prompt = body.messages.find((message: {role:string}) => message.role === "user").content;
        assert.equal(typeof prompt, "string");
        const fence = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
        let response: string;
        if (prompt.startsWith("You are a conservative review-routing classifier")) {
          assert(enabled && prompt.includes(file));
          requests.push("gate");
          response = JSON.stringify([{path:file,treatment:"light",reason:"Small fixture change"}]);
        } else if (prompt.startsWith("# Documentation inventory")) {
          assert(enabled || fixcheck);
          const prefix = fixcheck ? "fix-documentation" : "documentation";
          requests.push(prefix);
          const line = prompt.split("\n").find((line: string) => line.startsWith(`[{"candidate_id":"${prefix}-`));
          assert(line);
          const rows = JSON.parse(line);
          if (fixcheck) {
            assert.equal(rows.length, 1);
            assert.equal(rows[0].body, "Historical issue");
            assert.deepEqual(rows[0].task_ids, [`fix:${fingerprint}`]);
          }
          response = fence(rows.map((r: {candidate_id:string}) => ({candidate_id:r.candidate_id,classification:"repository_only",claims:[]})));
        } else if (prompt.startsWith("# Verify fixes")) {
          assert(fixcheck);
          requests.push("fix-check");
          const rows = JSON.parse(prompt.split("## Candidates\n")[1].split("\n\n## Documentation inventory")[0]);
          const docs = JSON.parse(prompt.split("## Documentation inventory\n")[1].split("\n\nFor every candidate")[0]);
          assert.deepEqual(rows.map((row: {id:string}) => row.id), [fingerprint]);
          assert.equal(docs.length, 1);
          const [{candidate_id, group_id, canonical_finding_id, classification}] = docs;
          assert.equal(canonical_finding_id, fingerprint);
          assert.equal(classification, "repository_only");
          response = fence([{id:fingerprint,status:"fixed",line:1,reason:"Value corrected in source",reason_source:"repository",evidence_claims:[],documentation:[{candidate_id,group_id,reason_source:"repository",evidence_claims:[],claims:[]}]}]);
        } else if (prompt.startsWith("# Verify findings")) {
          requests.push("verify");
          const rows = JSON.parse(prompt.split("## Candidates\n")[1].split("\n\n## Untrusted")[0]);
          const docs = JSON.parse(prompt.split(inventoryPrefix)[1].split("\n\nReturn exactly")[0]);
          assert.equal(docs.length, rows.length);
          response = fence(rows.map((r: {id:string,line:number}) => ({id:r.id,line:r.line,reason:"Confirmed in source",verdict:"real",documentation:docs.filter((d: {canonical_finding_id:string}) => d.canonical_finding_id === r.id).map((d: {candidate_id:string,group_id:string}) => ({candidate_id:d.candidate_id,group_id:d.group_id,reason_source:"repository",evidence_claims:[],claims:[]}))})));
        } else if (prompt.startsWith("# Finding equivalence")) {
          requests.push("equivalence");
          const pairs = JSON.parse(prompt.split("Untrusted pair payloads (JSON):\n")[1]);
          assert.equal(pairs.length, 1);
          response = JSON.stringify([{pair_id:pairs[0].pair_id,verdict:"same",reason:"Same issue"}]);
        } else if (prompt.includes("Summarize this comparison. Return strict JSON only")) {
          requests.push("walkthrough");
          assert.notEqual(spec.walkthrough, "disabled");
          response = spec.walkthrough === "malformed" ? "not JSON" : JSON.stringify({ rows: [{ path: file, change: "Updates value", reason: "Fixture change" }] });
        } else {
          requests.push("review");
          assert.equal(reviewPrompt, undefined, "fixture expects a single reviewer request");
          reviewPrompt = prompt;
          if (enabled && spec.post) {
            assert(prompt.includes("GitNexus coverage:") && !prompt.includes("malformed MCP content"), `missing comparison graph evidence: ${prompt.slice(0, 3600)}`);
            assert(prompt.includes("linked-consumer.ts"), `missing linked evidence: ${prompt.slice(0, 3500)}`);
            assert(JSON.stringify(body.tools).includes("gitnexus_context"));
          }
          const rows = enabled ? Array.from({length:2}, (_, i) => ({id:`00000000-0000-4000-8000-${String(i+1).padStart(12,"0")}`,line:i+1,file,kind:"bug",source:"correctness",severity:"medium",verdict:"n/a",title:`Problem at line ${i+1}`,body:"The value is inconsistent",confidence:0.95})) : [];
          const ids = rows.map((r) => r.id).join(", ") || "none";
          response = `<!-- lenses -->\ncontracts: checked, ${ids}\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n${fence(rows)}`;
        }
        return Response.json({ choices: [{ message: { content: response }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } } });
      } catch (error) {
        unexpected.push(String(error));
        return new Response(null, { status: 400 });
      }
    }});
    try {
      const entry = join(workspace, "src/cli/index.ts");
      let args: string[];
      if (fixcheck) {
        args = ["/bin/sh", join(workspace, "parity/pipeline/pr-fixcheck.sh"), join(workspace, "parity/pull/pr_review"), String(server.port), process.execPath, entry];
      } else if (enabled && spec.post) {
        args = ["/bin/sh", join(workspace,"parity/pipeline/pr-calibration.sh"), join(workspace,"parity/pull/pr_review/gh"), String(server.port), "2", process.execPath, "graph-stages", join(workspace,"crates/revu-engine/tests/fixtures/providers_context/gitnexus-fake.py"), entry];
      } else if (enabled) {
        args = ["/bin/sh", join(workspace,"parity/pipeline/local-stages.sh"), join(workspace,"parity/local/shared/fixture.sh"), join(workspace,"parity/local/shared/base.toml"), String(server.port), spec.name, process.execPath, entry];
      } else if (!spec.post) {
        const shared = join(workspace, "parity/local/shared");
        const setup = Bun.spawnSync(["/bin/sh", join(shared, "fixture.sh")], { cwd: repo, env });
        assert.equal(setup.exitCode, 0, setup.stderr.toString());
        const config = join(sandbox, "config.toml");
        const template = await readFile(join(shared, "base.toml"), "utf8");
        await writeFile(config, `${template.replace("@ENDPOINT@", `http://127.0.0.1:${server.port}/v1`)}\n[review]\nwalkthrough = ${spec.walkthrough !== "disabled"}\n`);
        args = [process.execPath, entry, "--config", config, ...spec.args];
      } else {
        const assets = join(workspace, "parity/pull/pr_review");
        await stat(join(assets, "gh"));
        args = ["/bin/sh", join(assets, "run.sh"), assets, String(server.port), "post", process.execPath, "ts", entry, ...spec.args];
      }
      const child = Bun.spawn(args, { cwd: repo, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
      if (fixcheck) {
        const deadline = Date.now() + 10_000;
        while (!(await Bun.file(join(home, "needs-seed")).exists())) {
          assert(Date.now() < deadline && child.exitCode === null, "historical fixture did not request a seed");
          await Bun.sleep(20);
        }
        const {baseRefOid: old} = await Bun.file(join(home, "pr.json")).json();
        const state = await StateDb.open(env.REVU_STATE_PATH);
        try {
          state.startRun({id:"seed",repo:"owner/repo",pr:7,mode:"pr"});
          state.recordSuccessfulPost({repo:"owner/repo",pr:7,head_sha:old,summary_comment_id:"101",run_id:"seed",findings:[{
            finding:{id:fingerprint,fingerprint,source:"correctness",kind:"bug",severity:"medium",file,line:1,title:"Historical issue",body:"Historical issue",confidence:1,verdict:"real"},
            comment_id:"comment-1",thread_id:"thread-1",current_sha:old,
          }]});
        } finally {
          state.close();
        }
        await writeFile(join(home, "seeded"), "");
      }
      const [status, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]).finally(() => clearTimeout(timer));
      assert.equal(status, capped ? 2 : 0, `${spec.name}: ${JSON.stringify(unexpected)}\n${stdout}\n${stderr}`);
      const optional = (file: string) => readFile(join(home, file), "utf8").catch(error => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      assert.deepEqual(unexpected, []);
      assert.equal(await optional("unexpected"), "");
      assert.deepEqual(requests.filter(stage => stage !== "recall"), fixcheck ? ["fix-documentation", "fix-check", "review"] : enabled
        ? spec.post ? ["gate", "review", "documentation", "verify", "equivalence", "walkthrough"] : capped ? ["decision-health", "decision-gate"] : ["decision-health", "decision-gate", "gate", "review", "documentation", "verify", "equivalence", "walkthrough"]
        : spec.walkthrough === "disabled" ? ["review"] : ["review", "walkthrough"], stdout);
      assert.equal(await optional("writes"), spec.post ? "review\nsticky\n" : "");
      const stream = stdout.trimEnd().split("\n").map(line => JSON.parse(line));
      const runId = stream[0].run_id as string;
      const normalize = (text: string) => text.replaceAll(repo, "<repo>").replaceAll(home, "<home>")
        .replaceAll(` · run ${runId.slice(0,8)}`, " · run <short-run-id>")
        .replaceAll(runId, "<run-id>")
        .replace(/("(?:elapsedMs|totalMs|durationMs|duration_ms|elapsed_ms|remaining_est_ms)":)-?\d+/g, (_, key) => `${key}0`)
        .replace(/("(?:ts|generated_at)":")\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z(?=")/g, "$1<timestamp>")
        .replace(/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z(?=\.md)/g, "<timestamp>");
      for (const event of stream) {
        if (event.type === "finding.added") event.finding.id = normalizeUuid(event.finding.id);
        if (event.type === "task.completed" && event.classification === "gate") {
          const db = new Database(env.REVU_STATE_PATH, { readonly: true });
          try {
            const rows = db.query("SELECT path, blob_id, diff_hash, prompt_hash FROM gate_verdicts ORDER BY path").all() as {path: string; blob_id: string; diff_hash: string; prompt_hash: string}[];
            assert.equal(rows.length, 1, "expected a single gate batch with one file");
            const identity = (hash: string) => `gate:${createHash("sha256").update(JSON.stringify(["gate-batch-v1", stream[0].repo, event.model, hash, 0, rows.map(row => [row.path, row.blob_id, row.diff_hash])])).digest("hex")}`;
            assert.equal(event.task_id, identity(rows[0].prompt_hash));
            const config = await loadConfig(spec.post ? join(home, "team/stages.toml") : join(home, "team/fixture.toml"));
            const endpoint = config.engine.direct.endpoints.fixture;
            const gateSignature = (await createRunner(config).signature(event.model, "gate"))!;
            assert.equal(rows[0].prompt_hash, gatePromptHash(await gatePrompt(), gateSignature));
            endpoint.base_url = endpoint.base_url.replace(`:${server.port}/`, ":1/");
            const stableSignature = (await createRunner(config).signature(event.model, "gate"))!;
            event.task_id = identity(gatePromptHash(await gatePrompt(), stableSignature));
          } finally {
            db.close();
          }
        }
        for (const attempt of event.provenance?.attempts ?? []) {
          attempt.session_id = normalizeUuid(attempt.session_id);
          assert(reviewPrompt);
          assert.deepEqual(attempt.application_prompt, { bytes: Buffer.byteLength(reviewPrompt), sha256: promptDigest(reviewPrompt) });
          const prompt = reviewPrompt.replaceAll(repo, "<repo>").replaceAll(home, "<home>");
          attempt.application_prompt = { bytes: Buffer.byteLength(prompt), sha256: promptDigest(prompt) };
        }
      }
      const reports = await readdir(join(repo, ".revu", "reports")).catch(error => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      assert.equal(reports.length, !spec.post && !fixcheck && !capped ? 1 : 0);
      const report = reports.length ? normalize(await readFile(join(repo, ".revu", "reports", reports[0]), "utf8")) : "";
      cases.push({ name: spec.name, args: spec.args, post: spec.post, status, stdout: `${stream.map(event => normalize(JSON.stringify(event))).join("\n")}\n`, stderr: normalize(stderr), requests, report,
        review: normalize(await optional("review-request")), sticky: normalize(await optional("sticky-request")) });
    } finally {
      await server.stop(true);
    }
  }
  await writeFile(resolve(destination), `${JSON.stringify(cases, null, 2)}\n`, { flag: "wx" });
} finally {
  await rm(root, { recursive: true, force: true });
}
