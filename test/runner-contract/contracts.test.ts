import { describe, expect, test } from "bun:test";
import { DirectRunner } from "../../src/runner/direct.ts";
import { loadAgentRegistry } from "../../src/runner/registry.ts";
import { RunFailure } from "../../src/runner/runner.ts";
import { parseFindings } from "../../src/stages/review.ts";
import {
  createGitTool,
  createSearchTools,
  gitnexusContext,
  gitnexusImpact,
  readFile,
  readSignatures,
} from "../../src/tools/index.ts";
import { normalizeToolPolicy } from "../../src/tools/policy.ts";
import { expectApplicationPrompt, expectRunFailureShape } from "./assertions.ts";
import { fakeServer } from "./fake-server.ts";

const options = { agent: "reviewer", model: "openai/gpt", prompt: "[]", cwd: process.cwd() } as const;
const answer = (content = "[]") => ({
  content,
  finish_reason: "stop",
  usage: { prompt_tokens: 1, completion_tokens: 1 },
});

import { chatFixture, codexOptions } from "./codex-fixture.ts";

const registry = loadAgentRegistry();
const makeDirect = async (
  request: (
    endpoint: unknown,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<ReturnType<typeof answer>>,
  transport: "openai-compatible" | "openai-codex",
) => {
  const policy = normalizeToolPolicy({
    ignore: [],
    gitnexus: { launcher: process.execPath, cwd: process.cwd(), repo: "revu" },
  });
  if (transport === "openai-codex") {
    const fixture = await codexOptions(chatFixture(request));
    return new DirectRunner({ ...fixture.options, registry, policy });
  }
  return new DirectRunner({
    endpoints: {
      local: {
        transport: "openai-compatible",
        base_url: "http://127.0.0.1:1",
        request_timeout_ms: 1_000,
        prompt_cache_key: false,
        reasoning_effort: false,
        provider_routing: false,
      },
    },
    models: [["openai/gpt", "local"]],
    registry,
    policy: normalizeToolPolicy({
      ignore: [],
      gitnexus: { launcher: process.execPath, cwd: process.cwd(), repo: "revu" },
    }),
    request,
  });
};

function validates(schema: unknown, value: unknown): boolean {
  if (!schema || typeof schema !== "object") return true;
  const s = schema as Record<string, unknown>;
  if (s.type === "string")
    return (
      typeof value === "string" &&
      (!s.minLength || value.length >= Number(s.minLength)) &&
      (!s.maxLength || value.length <= Number(s.maxLength)) &&
      (!Array.isArray(s.enum) || s.enum.includes(value))
    );
  if (s.type === "integer")
    return Number.isInteger(value) && (!s.minimum || Number(value) >= Number(s.minimum));
  if (s.type === "array") return Array.isArray(value) && value.every((item) => validates(s.items, item));
  if (s.type !== "object" || !value || typeof value !== "object" || Array.isArray(value))
    return s.type !== "object";
  const input = value as Record<string, unknown>;
  const properties = s.properties as Record<string, unknown>;
  const dependentRequired = s.dependentRequired as Record<string, string[]> | undefined;
  return (
    !(s.required as string[] | undefined)?.some((key) => !(key in input)) &&
    Object.entries(dependentRequired ?? {}).every(
      ([key, required]) => !(key in input) || required.every((dependency) => dependency in input),
    ) &&
    Object.entries(input).every(([key, item]) =>
      key in properties ? validates(properties[key], item) : s.additionalProperties !== false,
    )
  );
}

for (const transport of ["openai-compatible", "openai-codex"] as const)
  describe(`runner contract ${transport}`, () => {
    const direct = (request: Parameters<typeof makeDirect>[0]) => makeDirect(request, transport);
    test("preserves application prompt and canonical correctness findings across Direct request paths", async () => {
      const id = "123e4567-e89b-42d3-a456-426614174000";
      const payload = `<!-- lenses -->
contracts: checked, ${id}
lifecycle: checked, none
error flow: checked, none
placeholders/drift: checked, none
persistence: checked, none
concurrency/ordering: checked, none
inputs and boundaries: checked, none
<!-- /lenses -->
[{"id":"${id}","source":"correctness","kind":"bug","severity":"high","file":"src/runner/direct.ts","line":97,"end_line":97,"rule_id":"test:runner-contract","title":"Tool failure must preserve caller cancellation","body":"The lifecycle path must retain abort provenance.","confidence":0.95,"verdict":"real"}]`;
      const server = fakeServer(() =>
        Response.json({
          choices: [{ message: { content: payload }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      );
      try {
        const directResult = await new DirectRunner({
          endpoints: {
            local: {
              transport: "openai-compatible",
              base_url: server.baseUrl,
              request_timeout_ms: 1_000,
              prompt_cache_key: false,
              reasoning_effort: false,
              provider_routing: false,
            },
          },
          models: [["openai/gpt", "local"]],
          registry,
          policy: normalizeToolPolicy({ ignore: [] }),
        }).run({ ...options, prompt: payload });
        const injectedResult = await (await direct(async () => answer(payload))).run({
          ...options,
          prompt: payload,
        });
        expectApplicationPrompt(directResult, payload);
        expectApplicationPrompt(injectedResult, payload);
        const directFindings = parseFindings(directResult.text);
        expect(directFindings).toHaveLength(1);
        expect(directFindings).toEqual(parseFindings(injectedResult.text));
      } finally {
        server.stop();
      }
    });

    test("rejects maxSteps and exposes comparable partial failures", async () => {
      await expect((await direct(async () => answer())).run({ ...options, maxSteps: 1 })).rejects.toThrow(
        "maxSteps is not supported; use maxTurns instead",
      );
      const error = await (
        await direct(async () => {
          throw new RunFailure("failed", {
            usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
            steps: 0,
          });
        })
      )
        .run(options)
        .then(
          () => new Error("expected rejection"),
          (error: unknown) => error,
        );
      expect(error).toBeInstanceOf(RunFailure);
      expectRunFailureShape(error);
    });

    test("advertised schemas match concrete Zod tools for representative inputs", async () => {
      let body: Record<string, unknown> | undefined;
      await (
        await direct(async (_endpoint, request) => {
          body = request;
          return answer();
        })
      ).run(options);
      expect(body).toBeDefined();
      if (!body) throw new Error("missing captured request");
      const advertised = new Map(
        (body.tools as Array<{ function: { name: string; parameters: unknown } }>).map((tool) => [
          tool.function.name,
          tool.function.parameters,
        ]),
      );
      const search = createSearchTools();
      const concrete = {
        read_file: readFile,
        read_signatures: readSignatures,
        grep: search.grep,
        glob: search.glob,
        list: search.list,
        git: createGitTool(registry.reviewer.git_allow),
        gitnexus_impact: gitnexusImpact,
        gitnexus_context: gitnexusContext,
      };
      const cases: Array<[keyof typeof concrete, unknown, unknown]> = [
        ["read_file", { path: "a" }, { path: "" }],
        ["read_signatures", { path: "a" }, { path: "" }],
        ["grep", { pattern: "x" }, { pattern: "" }],
        ["glob", { pattern: "x" }, { pattern: "" }],
        ["list", { path: "" }, { path: 1 }],
        ["git", { subcommand: registry.reviewer.git_allow[0], args: [] }, { subcommand: 1, args: [] }],
        ["gitnexus_impact", { symbol: "x" }, { symbol: "" }],
        ["gitnexus_context", { name: "x" }, { name: "" }],
      ];
      for (const [name, valid, invalid] of cases) {
        const schema = advertised.get(name);
        expect(validates(schema, valid)).toBe(concrete[name].schema.safeParse(valid).success);
        expect(validates(schema, invalid)).toBe(concrete[name].schema.safeParse(invalid).success);
      }
      const readFileSchema = advertised.get("read_file");
      for (const value of [
        { path: "a" },
        { path: "a", start_line: 1, end_line: 2 },
        { path: "a", start_line: 1 },
        { path: "a", end_line: 2 },
      ]) {
        expect(validates(readFileSchema, value)).toBe(readFile.schema.safeParse(value).success);
      }
      expect(advertised.has("gitnexus_impact")).toBe(true);
      expect(advertised.has("gitnexus_context")).toBe(true);
    });
  });
