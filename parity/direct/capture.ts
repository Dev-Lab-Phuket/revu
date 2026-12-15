// Run from an isolated child environment against the pinned TS checkout.
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const [checkout, output] = process.argv.slice(2);
if (!checkout || !output) throw new Error("usage: bun capture.ts BASELINE OUTPUT");
if (!process.env.HOME || !process.env.XDG_CONFIG_HOME || !process.env.REVU_STATE_PATH || !process.env.REVU_CONFIG_PATH)
  throw new Error("run through parity/direct/capture.sh");
const revision = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
if (revision !== "9edfdfb73dab85e739a73b6014fbc1b9e6d36574") throw new Error("wrong reference revision");
const load = (file: string) => import(pathToFileURL(join(checkout, file)).href);
const { loadAgentRegistry, registryDigest } = await load("src/runner/registry.ts");
const { DirectRunner } = await load("src/runner/direct.ts");
const { normalizeToolPolicy } = await load("src/tools/policy.ts");
const fence = await load("src/stages/json-fence.ts");
const { effectiveReviewIgnore } = await load("src/input/selection.ts");
const registry = loadAgentRegistry();
const agents = Object.entries(registry).map(([name, asset]: [string, any]) => ({
  name,
  definition: asset.definitionBytes.toString("utf8"),
  raw: asset.promptBytes.toString("utf8"),
  runtime: asset.prompt,
}));
const model = "provider/model";
const prompt = "Stable prompt\n<!-- revu:volatile -->\nVolatile context";
const cases = [];
for (const transport of ["openai-compatible", "anthropic"]) {
  const base = {
    transport, base_url: "http://127.0.0.1:9161/v1", request_timeout_ms: 1000,
    ...(transport === "anthropic"
      ? { max_tokens: 2048, thinking: false, thinking_budgets: { low: 1024, medium: 4096, high: 16384 } }
      : { prompt_cache_key: false, reasoning_effort: false, provider_routing: false }),
  };
  for (const [name, patch, ignore, reverse] of [
    ["base", {}, [], false],
    ["path", { base_url: "http://127.0.0.1:9161/other" }, [], false],
    ["host", { base_url: "http://127.0.0.1:9162/v1" }, [], false],
    ["credentials", { api_key_env: "SYNTHETIC_OTHER" }, [], false],
    ["billing", { billing: "subscription" }, [], false],
    ["order", {}, [], true],
    ["ignore", {}, [" ./secret/ ", "secret/**", "!omit", "oops[", "../outside", "z.ts"], false],
    ["capability", transport === "anthropic" ? { max_tokens: 20000, thinking: true } : { prompt_cache_key: true }, [], false],
    ["pin", transport === "anthropic" ? {} : { provider_pin: { "provider/*": ["first"], "provider/model": ["second"] } }, [], false],
  ] as const) {
    const selected = reverse ? { ...registry, reviewer: { ...registry.reviewer, tools: [...registry.reviewer.tools].reverse() } } : registry;
    const endpoint = { ...base, ...patch };
    let body;
    const runner = new DirectRunner({
      endpoints: { local: endpoint }, models: [[model, "local"]], registry: selected,
      policy: normalizeToolPolicy({ ignore }),
      request: async (_: unknown, requestBody: unknown) => { body = JSON.parse(JSON.stringify(requestBody)); return { content: "ok", finish_reason: "stop" }; },
      anthropicRequest: async (_: unknown, requestBody: unknown) => { body = JSON.parse(JSON.stringify(requestBody)); return { text: "ok", tool_calls: [], content: [{ type: "text", text: "ok" }] }; },
    });
    const signature = await runner.signature(model, "reviewer");
    if (name === "base") {
      await runner.run({ agent: "reviewer", model, prompt, cwd: process.env.HOME });
      if (!body) throw new Error("reference did not dispatch to fixture callback");
    }
    cases.push({ name, endpoint, ignore, reverse, signature, body });
  }
}
const fenced = [" prose ```json []``` end ", "```json []``` then ```json [1]```", '```json ["```json and ```"]```', "```json [", " [1] "];
const fences = fenced.map((text) => ({ text, strict: fence.extractFencedJson(text, true) ?? null,
  permissive: fence.extractFencedJson(text) ?? null, first: fence.extractFencedJson(text, false, true) ?? null,
  iterate: [...fence.fencedJsonPayloads(text)], output: (() => { try { return fence.extractJson(text); } catch { return null; } })() }));
const changedAsk = { ...registry, ask: { ...registry.ask, promptBytes: Buffer.from("changed Ask prompt") } };
const repoIgnore = [" .private/ ", "!unignore", "[broken", "../unsafe", "**/.hidden"];
const ignores = [undefined, [], ["./selected/**"]].map((reviewIgnore) => ({
  reviewIgnore: reviewIgnore ?? null, repoIgnore,
  result: normalizeToolPolicy({ ignore: effectiveReviewIgnore({ reviewIgnore, repoIgnore }) }).ignore,
}));
const diagnostics = [];
for (const [name, endpoints, models, requiredModels] of [
  ["empty", {}, [], []],
  ["unmatched", { local: { transport: "openai-compatible", base_url: "http://127.0.0.1:1" } }, [["other", "local"]], [model]],
  ["dangling", {}, [[model, "missing"]], []],
  ["missing-designation", { local: { transport: "openai-compatible", base_url: "https://fixture.invalid" } }, [[model, "local"]], [model]],
  ["missing-variable", { local: { transport: "anthropic", base_url: "https://fixture.invalid", api_key_env: "UNSET_FIXTURE" } }, [[model, "local"]], [model]],
] as const) {
  const runner = new DirectRunner({ endpoints, models, requiredModels, registry, policy: normalizeToolPolicy({ ignore: [] }) });
  diagnostics.push({ name, ...(await runner.check()) });
}
await Bun.write(output, JSON.stringify({ agents, digest: registryDigest(registry), ask: registryDigest(registry, "ask"),
  changedAsk: registryDigest(changedAsk, "ask"), model, prompt, cases, fences, ignores, diagnostics }, null, 2) + "\n");
