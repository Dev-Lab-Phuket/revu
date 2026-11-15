import { expect, test } from "bun:test";
import { getModels } from "@mariozechner/pi-ai";
import { ConfigSchema } from "../src/config.ts";
import { framedDigest } from "../src/input/pack.ts";
import {
  CODEX_CAPABILITY_POLICY,
  CODEX_MODEL_CATALOG,
  CODEX_MODEL_OVERLAY,
  CODEX_OVERLAY_POLICY,
  codexSignatureCapabilities,
  lookupCodexModel,
  resolveCodexEffort,
  resolveCodexModel,
} from "../src/runner/codex-capabilities.ts";
import { configuredCodexStores, selectCodexStore } from "../src/runner/codex-route.ts";
import { DirectRunner } from "../src/runner/direct.ts";
import { loadAgentRegistry, registryDigest } from "../src/runner/registry.ts";
import { TOOL_LAYER_VERSION, normalizeToolPolicy } from "../src/tools/policy.ts";

const endpoint = {
  transport: "openai-codex" as const,
  auth_file: "/private/fake/one.json",
  max_concurrency: 2,
  request_timeout_ms: 300000,
  reasoning_effort: true,
};
test("pinned capability catalog exactly matches public SDK metadata offline", () => {
  const actual = getModels("openai-codex").map(({ id, reasoning, thinkingLevelMap }) => ({
    id,
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
  }));
  expect(CODEX_MODEL_CATALOG).toEqual(actual);
});

test("exact catalog and exact mappings; aliases never guess replacements or entitlement", () => {
  const model = resolveCodexModel(endpoint, "openai/gpt-5.1-codex-max");
  expect(model.id).toBe("gpt-5.1-codex-max");
  expect(resolveCodexModel({ ...endpoint, model_map: { "openai/alias": model.id } }, "openai/alias").id).toBe(
    model.id,
  );
  for (const id of ["openai/gpt-5.6-terra", "openai/GPT-5.1-CODEX-MAX", "openai/*"])
    expect(() => resolveCodexModel(endpoint, id)).toThrow("pinned catalog");
  expect(() =>
    resolveCodexModel(
      { ...endpoint, model_map: { "openai/gpt-5.1-codex-max": "unknown" } },
      "openai/gpt-5.1-codex-max",
    ),
  ).toThrow("pinned catalog");
  expect(() =>
    resolveCodexModel({ ...endpoint, model_map: { "openai/*": model.id } }, "openai/alias"),
  ).toThrow();
  expect(CODEX_CAPABILITY_POLICY.instructions.backendAcceptance).toBe("unverified");
  expect(codexSignatureCapabilities(endpoint, model)).toMatchObject({
    sdk: "0.73.1",
    policy: {
      instructions: { version: 1, source: "registry-exact", backendAcceptance: "unverified" },
      schemas: { version: 1, adaptation: "unchanged-json-schema" },
      reasoning: { version: 1, variants: ["low", "medium", "high"] },
      usage: {
        version: 2,
        inputPartition: "native-disjoint-cache-read-write",
        cacheWriteSource: "input_tokens_details.cache_write_tokens",
        incompleteInput: "unallocated-residual-zero-lower-bound",
        outputIncludesReasoning: true,
      },
    },
    reasoning_effort: true,
    supported_efforts: ["low", "medium", "high"],
  });
});
const overlayModels = ["gpt-6.1-sol", "gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"];
for (const id of overlayModels)
  test(`exact own mapping admits overlay backend ${id}`, () => {
    const canonical = `openai/${id}`;
    const model = resolveCodexModel({ ...endpoint, model_map: { [canonical]: id } }, canonical);
    expect(model).toEqual({ id, reasoning: true });
    for (const effort of ["low", "medium", "high"] as const)
      expect(resolveCodexEffort(model, true, effort)).toEqual({
        reasoningEffort: effort,
        variant_ignored: false,
      });
    expect(resolveCodexEffort(model, true, "xhigh")).toEqual({ variant_ignored: true });
    expect(resolveCodexEffort(model, false, "low")).toEqual({ variant_ignored: true });
    expect(resolveCodexEffort(model, true, undefined)).toEqual({ variant_ignored: false });
    for (const model_map of [
      undefined,
      Object.create({ [canonical]: id }),
      { "openai/*": id },
      { [canonical.toUpperCase()]: id },
      { [`${canonical}-typo`]: id },
      { [canonical]: id.toUpperCase() },
      { [canonical]: "unknown" },
    ])
      expect(() => resolveCodexModel({ ...endpoint, model_map }, canonical)).toThrow();
  });

test("unknown overlay neighbour fails closed even with an exact mapping", () => {
  expect(() =>
    resolveCodexModel(
      { ...endpoint, model_map: { "openai/gpt-6.1-sol-mini": "gpt-6.1-sol-mini" } },
      "openai/gpt-6.1-sol-mini",
    ),
  ).toThrow("pinned catalog");
});

test("overlay policy is frozen, selected-model-only and legacy signature bytes stay identical", () => {
  expect(Object.isFrozen(CODEX_MODEL_OVERLAY)).toBe(true);
  expect(Object.isFrozen(CODEX_OVERLAY_POLICY)).toBe(true);
  expect(CODEX_MODEL_OVERLAY.map(({ id }) => id)).toEqual(overlayModels);
  for (const entry of CODEX_MODEL_OVERLAY) expect(Object.isFrozen(entry)).toBe(true);
  const legacy = resolveCodexModel(endpoint, "openai/gpt-5.4");
  expect(JSON.stringify(codexSignatureCapabilities(endpoint, legacy))).toBe(
    JSON.stringify({
      sdk: "0.73.1",
      policy: CODEX_CAPABILITY_POLICY,
      reasoning_effort: true,
      supported_efforts: ["low", "medium", "high"],
      effort_map: { low: "low", medium: "medium", high: "high" },
    }),
  );
  const luna = { id: "gpt-5.6-luna", reasoning: true };
  const signature = codexSignatureCapabilities(endpoint, luna);
  expect(signature.model_policy).toEqual(CODEX_OVERLAY_POLICY);
  expect(codexSignatureCapabilities({ ...endpoint, auth_file: "/different/store" }, luna)).toEqual(signature);
  expect(codexSignatureCapabilities({ ...endpoint, reasoning_effort: false }, luna)).not.toEqual(signature);
  expect(JSON.stringify({ ...signature, model_policy: { ...CODEX_OVERLAY_POLICY, version: 2 } })).not.toBe(
    JSON.stringify(signature),
  );
  expect(lookupCodexModel("gpt-5.4")).toMatchObject({ contextWindow: 272000, maxTokens: 16384 });
  for (const id of overlayModels) {
    expect(lookupCodexModel(id)).toMatchObject({
      id,
      name: id,
      api: "openai-codex-responses",
      provider: "openai-codex",
      baseUrl: "https://chatgpt.com/backend-api",
      reasoning: true,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      input: ["text"],
      contextWindow: 0,
      maxTokens: 0,
    });
    expect(codexSignatureCapabilities(endpoint, { id, reasoning: true })).toEqual(signature);
  }
  for (const id of [
    "unknown",
    "gpt-6.1-sol-mini",
    "gpt-5.6-luna-typo",
    "GPT-5.6-LUNA",
    "gpt-5.6-*",
    "toString",
  ])
    expect(lookupCodexModel(id)).toBeUndefined();
  expect(() => resolveCodexModel({ ...endpoint, model_map: { "openai/*": luna.id } }, "openai/*")).toThrow();
});
test("subscription signature invalidates native usage v1 without changing other contributions", async () => {
  const registry = loadAgentRegistry();
  const model = resolveCodexModel(endpoint, "openai/gpt-5.4");
  const capabilities = codexSignatureCapabilities(endpoint, model);
  const signatureFor = (value: unknown) =>
    framedDigest("direct-runner", [
      Buffer.from(registryDigest(registry)),
      Buffer.from(String(TOOL_LAYER_VERSION)),
      Buffer.from("reviewer"),
      Buffer.from(JSON.stringify(["read_file", "read_signatures", "grep", "glob", "list", "git"])),
      Buffer.from("[]"),
      Buffer.from("openai-codex"),
      Buffer.from(model.id),
      Buffer.from(JSON.stringify(value)),
    ]);
  const signature = await new DirectRunner({
    endpoints: { sub: endpoint },
    models: [["openai/gpt-5.4", "sub"]],
    registry,
    policy: normalizeToolPolicy({ ignore: [] }),
    context: { kind: "owner-local" },
  }).signature("openai/gpt-5.4", "reviewer");
  expect(signature).toBe(signatureFor(capabilities));
  expect(signature).not.toBe(
    signatureFor({
      ...capabilities,
      policy: {
        ...CODEX_CAPABILITY_POLICY,
        usage: {
          version: 1,
          cacheWriteMeasured: false,
          inputIncludesCached: true,
          outputIncludesReasoning: true,
        },
      },
    }),
  );
});

test("central effort policy ignores disabled, unsupported and unknown variants", () => {
  const model = resolveCodexModel(endpoint, "openai/gpt-5.1-codex-max");
  for (const variant of ["low", "medium", "high"] as const)
    expect(resolveCodexEffort(model, true, variant)).toEqual({
      reasoningEffort: variant,
      variant_ignored: false,
    });
  expect(resolveCodexEffort(model, false, "high")).toEqual({ variant_ignored: true });
  expect(resolveCodexEffort({ ...model, reasoning: false }, true, "low")).toEqual({ variant_ignored: true });
  expect(resolveCodexEffort(model, true, "xhigh")).toEqual({ variant_ignored: true });
  expect(resolveCodexEffort({ ...model, thinkingLevelMap: { low: null } }, true, "low")).toEqual({
    variant_ignored: true,
  });
  expect(resolveCodexEffort(model, true, undefined)).toEqual({ variant_ignored: false });
  const mini = resolveCodexModel(endpoint, "openai/gpt-5.1-codex-mini");
  expect(resolveCodexEffort(mini, true, "low")).toEqual({
    reasoningEffort: "medium",
    variant_ignored: false,
  });
});
test("trusted stores coalesce aliases; ambiguous mutations and hosted context fail closed", () => {
  const config = ConfigSchema.parse({
    engine: {
      direct: {
        endpoints: {
          one: endpoint,
          alias: endpoint,
          two: { ...endpoint, auth_file: "/private/fake/two.json" },
        },
      },
    },
  });
  const stores = configuredCodexStores(config, { kind: "owner-local" }, "/private/fake");
  expect(stores).toEqual([
    { authFile: endpoint.auth_file, endpoints: ["one", "alias"] },
    { authFile: "/private/fake/two.json", endpoints: ["two"] },
  ]);
  expect(() => selectCodexStore(stores)).toThrow("--endpoint");
  expect(selectCodexStore(stores, "alias")).toEqual(stores[0]);
  expect(() => selectCodexStore(stores, "missing")).toThrow("Unknown");
  expect(selectCodexStore(stores.slice(0, 1))).toEqual(stores[0]);
  for (const kind of ["hosted", "multi-user", "on-behalf"] as const)
    expect(() => configuredCodexStores(config, { kind }, "/private/fake")).toThrow("owner-local");
});
