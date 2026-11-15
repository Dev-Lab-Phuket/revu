import { expect, test } from "bun:test";
import { parseAskResponse } from "../src/ask/service.ts";
import { ConfigSchema } from "../src/config.ts";
import { DirectRunner, defaultDirectRunnerOptions } from "../src/runner/direct.ts";
import { loadAgentRegistry, registryAgentNames, registryDigest } from "../src/runner/registry.ts";
import { normalizeToolPolicy } from "../src/tools/policy.ts";

test("Ask retains reviewer read-only allowlists without changing the reviewer contract", () => {
  const { ask, reviewer } = loadAgentRegistry();
  expect(ask.writes).toBe(false);
  expect(ask.tools).toEqual(reviewer.tools);
  expect(ask.git_allow).toEqual(reviewer.git_allow);
  expect(ask.tools).not.toContain("edit_file");
  expect(ask.output).toBe("text");
  expect(reviewer.output).toBe("findings");
  expect(reviewer.finalizer).toBe("budget exhausted; no more tool calls; output your findings now");
});

test("Ask prompt and definition changes invalidate Ask but not existing agent identities", () => {
  const registry = loadAgentRegistry();
  for (const field of ["promptBytes", "definitionBytes"] as const) {
    const changed = { ...registry, ask: { ...registry.ask, [field]: Buffer.from("changed") } };
    expect(registryDigest(changed)).toBe(registryDigest(registry));
    expect(registryDigest(changed, "ask")).not.toBe(registryDigest(registry, "ask"));
    for (const agent of registryAgentNames.filter((name) => name !== "ask")) {
      expect(registryDigest(changed, agent)).toBe(registryDigest(registry, agent));
    }
  }
});

for (const transport of ["openai-compatible", "anthropic", "openai-codex"] as const) {
  test(`${transport} preserves legacy signatures and binds Ask signatures to its assets`, async () => {
    const config = ConfigSchema.parse({
      engine: {
        direct: {
          endpoints: {
            local:
              transport === "openai-codex"
                ? { transport, auth_file: "/private/fake/ask-auth.json" }
                : {
                    transport,
                    base_url: "http://127.0.0.1:1",
                    ...(transport === "anthropic" ? { max_tokens: 4096 } : {}),
                  },
          },
          models: { "openai/**": "local" },
        },
      },
    });
    const registry = loadAgentRegistry();
    const makeRunner = (assets: typeof registry) =>
      new DirectRunner({
        ...defaultDirectRunnerOptions(config, normalizeToolPolicy({ ignore: [] })),
        registry: assets,
        context: { kind: "owner-local" },
      });
    const original = makeRunner(registry);
    for (const field of ["promptBytes", "definitionBytes"] as const) {
      const changed = makeRunner({ ...registry, ask: { ...registry.ask, [field]: Buffer.from("changed") } });
      const model = "openai/gpt-5.4";
      const askSignature = await original.signature(model, "ask");
      expect(askSignature).not.toBeNull();
      expect(await changed.signature(model, "ask")).not.toBe(askSignature);
      for (const agent of registryAgentNames.filter((name) => name !== "ask" && name !== "fixer")) {
        const legacy = await original.signature(model, agent);
        expect(legacy).not.toBeNull();
        expect(await changed.signature(model, agent)).toBe(legacy);
      }
    }
  });
}

test("Ask cap finalizer preserves its answer contract and disables tool execution", async () => {
  const config = ConfigSchema.parse({
    engine: {
      direct: {
        endpoints: { local: { transport: "openai-compatible", base_url: "http://127.0.0.1:1" } },
        models: { "openai/**": "local" },
      },
    },
  });
  const registry = loadAgentRegistry();
  let calls = 0;
  let initialTools: unknown;
  const runner = new DirectRunner({
    ...defaultDirectRunnerOptions(config, normalizeToolPolicy({ ignore: [] })),
    request: async (_endpoint, body) => {
      calls++;
      const messages = body.messages as Array<{ role: string; content: string }>;
      expect(messages[0]).toEqual({ role: "system", content: registry.ask.prompt });
      if (calls === 1) {
        initialTools = body.tools;
        return {
          content: "",
          finish_reason: "tool_calls",
          tool_calls: [{ id: "read", function: { name: "list", arguments: "{}" } }],
        };
      }
      expect(messages.at(-1)).toEqual({ role: "user", content: registry.ask.finalizer });
      expect(registry.ask.finalizer).toContain("answer and optional citations");
      expect(registry.ask.finalizer).not.toContain("findings");
      expect(body.tools).toEqual(initialTools);
      expect(body.tool_choice).toBe("none");
      return {
        content: JSON.stringify({ answer: "Insufficient context.", citations: [] }),
        finish_reason: "stop",
      };
    },
  });
  const result = await runner.run({
    agent: "ask",
    model: "openai/test",
    cwd: process.cwd(),
    prompt: "Explain the PR",
    maxTurns: 1,
  });
  expect(calls).toBe(2);
  expect(result.finalized_after_cap).toBe(true);
  expect(result.usage.turns).toBe(2);
  expect(parseAskResponse(result.text)?.answer).toBe("Insufficient context.");
});
