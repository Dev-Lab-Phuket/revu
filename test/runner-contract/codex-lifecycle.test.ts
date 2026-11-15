import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withCodexAuthLock } from "../../src/runner/codex-auth-lock.ts";
import {
  CodexRawResponse,
  CodexTransportError,
  classifyCodexError,
  readCodexError,
} from "../../src/runner/codex-raw-response.ts";
import { assertCodexResponseSecrets, codexSecretForms } from "../../src/runner/codex-secrets.ts";
import type { CodexInferenceRequest } from "../../src/runner/codex-worker-protocol.ts";
import { DirectRunner } from "../../src/runner/direct.ts";
import { loadAgentRegistry } from "../../src/runner/registry.ts";
import { MAX_FIX_FILE_BYTES, RunFailure, type WriteScope, fatalRunCode } from "../../src/runner/runner.ts";
import { SubscriptionCoordinator } from "../../src/state/subscription.ts";
import { normalizeToolPolicy } from "../../src/tools/policy.ts";
import { expectApplicationPrompt, expectRunFailureShape } from "./assertions.ts";
import { codexOptions, measuredUsage, nativeAnswer } from "./codex-fixture.ts";

const run = {
  agent: "reviewer",
  model: "openai/gpt",
  prompt: "[]",
  cwd: process.cwd(),
  cacheKey: "affinity",
  variant: "medium",
};

const base = { registry: loadAgentRegistry(), policy: normalizeToolPolicy({ ignore: [] }) };

for (const body of ["plain upstream failure", "<html>upstream failure</html>"])
  for (const [status, retry] of [
    [401, undefined],
    [403, undefined],
    [429, "0"],
    [429, undefined],
    [502, undefined],
    [503, undefined],
  ] as const)
    test(`Codex HTTP ${status} non-JSON lifecycle with Retry-After ${retry}`, async () => {
      let calls = 0;
      let refreshes = 0;
      const retries: string[] = [];
      const { options, store } = await codexOptions(
        async () => {
          if (++calls > 1) return nativeAnswer();
          const response = new Response(body, {
            status,
            headers: retry === undefined ? {} : { "retry-after": retry },
          });
          throw classifyCodexError(
            status,
            await readCodexError(response),
            response.headers.get("retry-after"),
          );
        },
        {
          sleep: async () => {},
          random: () => 0,
          codexOAuth: async () => {
            refreshes++;
            return { access: "rotated", refresh: "rotated-refresh", expires: Date.now() + 3600000 };
          },
        },
      );
      const pending = new DirectRunner({ ...base, ...options }).run({
        ...run,
        telemetry: { onRetry: (event) => retries.push(event.reason) },
      });
      if (status === 429 && retry === undefined) {
        const error = await rejected(pending);
        expect(fatalRunCode(error)).toBe("quota_uncertain");
        expect(await new SubscriptionCoordinator(store).cooldown()).toMatchObject({
          classification: "uncertain",
        });
        expect(calls).toBe(1);
        expect(retries).toEqual([]);
      } else {
        expect((await pending).text).toBe("[]");
        expect(calls).toBe(2);
        expect(retries).toEqual([
          status === 401 || status === 403 ? "authentication refresh" : `http ${status}`,
        ]);
      }
      expect(refreshes).toBe(status === 401 || status === 403 ? 1 : 0);
    });

test("model-free admission never exposes an auth-derived coordinator initialization pathname", async () => {
  let dispatches = 0;
  const { options, store } = await codexOptions(async () => {
    dispatches++;
    return nativeAnswer();
  });
  const sub = options.endpoints.sub;
  if (sub?.transport !== "openai-codex") throw new Error("missing endpoint");
  // The auth basename and bootstrap lock fit NAME_MAX; the private init suffix does not.
  const basename = `private-auth-canary-${"x".repeat(191)}`;
  const authFile = join(store.path, "..", basename);
  const runner = new DirectRunner({
    ...base,
    ...options,
    endpoints: { sub: { ...sub, auth_file: authFile } },
  });
  const announcements: string[] = [];
  const error = await rejected(runner.freezeRoutes([run.model], (message) => announcements.push(message)));
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe(
    "Cannot initialize private subscription coordinator; check storage access",
  );
  const outward =
    String(error) + JSON.stringify(error) + String((error as Error).cause) + JSON.stringify(announcements);
  expect(outward).not.toContain(authFile);
  expect(outward).not.toContain(basename);
  expect((error as Error).cause).toBeUndefined();
  expect(dispatches).toBe(0);
});

for (const [name, marker, repetitions] of [
  ["escaped quotes", String.fromCharCode(92, 34), 40000],
  ["json markers", "json", 65536],
  ["opening fences", "```json", 40000],
] as const)
  for (const size of [128, repetitions])
    test(`malformed projection inspection stays bounded: ${name} x ${size}`, () => {
      const malformed = marker.repeat(size);
      const message = nativeAnswer(malformed).message;
      const indexOf = String.prototype.indexOf;
      const parse = JSON.parse;
      let searchUnits = 0;
      let decodeUnits = 0;
      // The joined text and its native block are each inspected. Allow fixed
      // metadata overhead, but not repeated searches/parses of the same suffix.
      const searchBound = 6 * malformed.length + 1024;
      const decodeBound = 4 * malformed.length + 1024;
      const searches = spyOn(String.prototype, "indexOf").mockImplementation(function (
        this: string,
        needle: string,
        offset = 0,
      ) {
        const end = indexOf.call(this, needle, offset);
        // Count the searched span, not just invocations: one failed suffix
        // search per marker would otherwise hide quadratic work.
        searchUnits += (end < 0 ? this.length : end + needle.length) - offset;
        if (searchUnits > searchBound) throw new Error("projection search work exceeded linear bound");
        return end;
      });
      const decodes = spyOn(JSON, "parse").mockImplementation((text, reviver) => {
        decodeUnits += text.length + 1; // Include empty projection attempts.
        if (decodeUnits > decodeBound) throw new Error("projection decode work exceeded linear bound");
        return parse(text, reviver);
      });
      // A simulated scheduling pause cannot affect the correctness gate.
      let elapsed = 0;
      const clock = spyOn(performance, "now").mockImplementation(() => {
        elapsed += 1000;
        return elapsed;
      });
      let clockCalls = 0;
      let failure: unknown;
      try {
        assertCodexResponseSecrets(message, [], measuredUsage);
      } catch (error) {
        failure = error;
      } finally {
        clockCalls = clock.mock.calls.length;
        clock.mockRestore();
        decodes.mockRestore();
        searches.mockRestore();
      }
      expect(failure).toBeUndefined();
      expect(clockCalls).toBe(0);
      expect(searchUnits).toBeGreaterThan(0);
      expect(searchUnits).toBeLessThanOrEqual(searchBound);
      expect(decodeUnits).toBeGreaterThanOrEqual(2 * malformed.length);
      expect(decodeUnits).toBeLessThanOrEqual(decodeBound);
    });

test("active Codex request cancellation fails and releases the parent lease", async () => {
  const abort = new AbortController();
  let calls = 0;
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  let active = false;
  const { options, store } = await codexOptions(async () => {
    calls++;
    active = true;
    enter();
    await barrier;
    active = false;
    return nativeAnswer();
  });
  const sub = options.endpoints.sub;
  if (sub?.transport !== "openai-codex") throw new Error("missing endpoint");
  const pending = new DirectRunner({
    ...base,
    ...options,
    endpoints: { sub: { ...sub, max_concurrency: 1 } },
  }).run({ ...run, signal: abort.signal });
  const outcome = rejected(pending);
  try {
    await entered;
    expect(active).toBe(true);
    abort.abort();
    expect(active).toBe(true);
  } finally {
    release();
  }
  const error = await outcome;
  expect(error).toBeInstanceOf(RunFailure);
  expectRunFailureShape(error);
  expect(error).toMatchObject({ message: "direct runner aborted" });
  expect(active).toBe(false);
  expect(calls).toBe(1);
  let acquired = false;
  await new SubscriptionCoordinator(store, 1).withRequest(
    async () => {
      acquired = true;
    },
    { timeoutMs: 100 },
  );
  expect(acquired).toBe(true);
}, 15000);

const rejected = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected failure");
    },
    (error: unknown) => error,
  );

for (const finalizer of [false, true])
  for (const form of ["current", "previous", "rotated", "encoded", "escaped"] as const)
    test(`Codex rejects joined ${form} echoes in ${finalizer ? "finalizer" : "ordinary"} responses`, async () => {
      let calls = 0;
      const previous = 'old/access"secret';
      const rotated = 'rotated/access"secret';
      const { options, store } = await codexOptions(
        async () => {
          calls++;
          if (finalizer && calls === 1)
            return nativeAnswer("", [{ id: "read", name: "read_file", arguments: { path: "README.md" } }]);
          const secret =
            form === "current"
              ? "fake-access-secret"
              : form === "previous"
                ? previous
                : form === "encoded"
                  ? encodeURIComponent(rotated)
                  : form === "escaped"
                    ? JSON.stringify(rotated).slice(1, -1)
                    : rotated;
          const response = nativeAnswer(secret.slice(0, 5));
          response.message.content.push({ type: "text", text: secret.slice(5) });
          return response;
        },
        {
          codexOAuth: async () => ({
            access: rotated,
            refresh: "rotated-refresh",
            expires: Date.now() + 3600000,
          }),
        },
      );
      if (form !== "current")
        await store.write({ access: previous, refresh: "old-refresh", expires: Date.now() + 100 });
      const error = await rejected(new DirectRunner({ ...base, ...options }).run({ ...run, maxTurns: 1 }));
      expect(fatalRunCode(error)).toBe("policy");
      expect(calls).toBe(finalizer ? 2 : 1);
      expect((error as RunFailure).partial.usage.input).toBe(finalizer ? 14 : 7);
      const outward = JSON.stringify(error) + String(error);
      for (const secret of [
        previous,
        rotated,
        encodeURIComponent(rotated),
        JSON.stringify(rotated).slice(1, -1),
        "fake-access-secret",
      ])
        expect(outward).not.toContain(secret);
    });

for (const finalizer of [false, true])
  for (const generation of ["current", "previous", "rotated"] as const)
    for (const encoding of ["literal", "unicode", "fenced"] as const)
      test(`Codex rejects joined JWT-derived ${generation} identity in ${encoding} ${finalizer ? "finalizer" : "ordinary"} findings`, async () => {
        const ids = {
          current: "private-current-identity",
          previous: "private-previous-identity",
          rotated: "private-rotated-identity",
        };
        const jwt = (id: string) =>
          `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: id } })).toString("base64url")}.fake`;
        let calls = 0;
        const { options, store } = await codexOptions(
          async () => {
            calls++;
            if (finalizer && calls === 1)
              return nativeAnswer("", [{ id: "read", name: "read_file", arguments: { path: "README.md" } }]);
            const id = ids[generation];
            const encoded =
              encoding === "literal"
                ? id
                : Array.from(
                    id,
                    (char) =>
                      `${String.fromCharCode(92)}u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
                  ).join("");
            const finding = `[{"file":"README.md","line":1,"severity":"high","kind":"bug","title":"echo","body":"${encoded}","confidence":1}]`;
            const text =
              encoding === "fenced" ? ["```json", finding, "```"].join(String.fromCharCode(10)) : finding;
            const split = text.indexOf(encoded) + Math.floor(encoded.length / 2);
            const response = nativeAnswer(text.slice(0, split));
            response.message.content.push({ type: "text", text: text.slice(split) });
            return response;
          },
          {
            codexOAuth: async () => ({
              access: jwt(ids.rotated),
              refresh: "rotated-refresh",
              expires: Date.now() + 3600000,
            }),
          },
        );
        await store.write({
          access: jwt(generation === "current" ? ids.current : ids.previous),
          refresh: "old-refresh",
          expires: Date.now() + (generation === "current" ? 3600000 : 100),
        });
        const error = await rejected(new DirectRunner({ ...base, ...options }).run({ ...run, maxTurns: 1 }));
        expect(fatalRunCode(error)).toBe("policy");
        expect(calls).toBe(finalizer ? 2 : 1);
        expect((error as RunFailure).partial.usage.input).toBe(finalizer ? 14 : 7);
        expect(JSON.stringify(error) + String(error)).not.toContain(ids[generation]);
      });

for (const finalizer of [false, true])
  for (const generation of ["current", "previous", "rotated"] as const)
    for (const secretKind of ["access", "refresh", "account", "derived"] as const)
      for (const splitBlocks of [false, true])
        for (const presentation of ["plain", "fenced", "unmatched-quote", "prose-quotes"] as const)
          test(`Codex rejects Unicode-escaped ${generation} ${secretKind} in ${splitBlocks ? "split" : "single"} ${presentation} ${finalizer ? "finalizer" : "ordinary"} finding JSON`, async () => {
            const credentials = Object.fromEntries(
              ["current", "previous", "rotated"].map((name) => {
                const derived = `private-${name}-derived-account`;
                return [
                  name,
                  {
                    access: `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: derived } })).toString("base64url")}.fake`,
                    refresh: `private-${name}-refresh`,
                    account: `private-${name}-account`,
                    derived,
                  },
                ];
              }),
            ) as Record<typeof generation, Record<typeof secretKind, string>>;
            const secret = credentials[generation][secretKind];
            const escaped = Array.from(
              secret,
              (char) => `${String.fromCharCode(92)}u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
            ).join("");
            let calls = 0;
            let refreshes = 0;
            let apiCalls = 0;
            const retries: unknown[] = [];
            const { options, store } = await codexOptions(
              async () => {
                calls++;
                if (finalizer && calls === 1)
                  return nativeAnswer("", [
                    { id: "read", name: "read_file", arguments: { path: "README.md" } },
                  ]);
                const json = `[{"file":"README.md","line":1,"severity":"high","kind":"bug","title":"echo","body":"${escaped}","confidence":1}]`;
                const fence = ["```json", json, "```"].join("\n");
                const text =
                  presentation === "plain"
                    ? json
                    : presentation === "fenced"
                      ? fence
                      : `${presentation === "unmatched-quote" ? 'Unfinished "quote' : 'The reviewer said "safe" but then "'}\n${fence}`;
                // Split inside a Unicode escape, not merely between complete tokens.
                const split = text.indexOf(escaped) + 3;
                const response = nativeAnswer(splitBlocks ? text.slice(0, split) : text, [
                  { id: "must-not-execute", name: "read_file", arguments: { path: "README.md" } },
                ]);
                if (splitBlocks) response.message.content.push({ type: "text", text: text.slice(split) });
                return response;
              },
              {
                codexOAuth: async () => {
                  refreshes++;
                  return {
                    ...credentials.rotated,
                    accountId: credentials.rotated.account,
                    expires: Date.now() + 3600000,
                  };
                },
                request: async () => {
                  apiCalls++;
                  throw new Error("unexpected paid fallback");
                },
              },
            );
            const initial = credentials[generation === "current" ? "current" : "previous"];
            await store.write({
              access: initial.access,
              refresh: initial.refresh,
              accountId: initial.account,
              expires: Date.now() + (generation === "current" ? 3600000 : 100),
            });
            const error = await rejected(
              new DirectRunner({ ...base, ...options }).run({
                ...run,
                maxTurns: 1,
                telemetry: { onRetry: (event) => retries.push(event) },
              }),
            );
            expect(error).toBeInstanceOf(RunFailure);
            expectRunFailureShape(error);
            expect(fatalRunCode(error)).toBe("policy");
            expect(calls).toBe(finalizer ? 2 : 1);
            expect(refreshes).toBe(generation === "current" ? 0 : 1);
            expect(apiCalls).toBe(0);
            expect(retries).toEqual([]);
            const partial = (error as RunFailure).partial;
            const turns = finalizer ? 2 : 1;
            expect(partial.usage).toMatchObject({
              input: 7 * turns,
              cache_read: 3 * turns,
              output: 2 * turns,
              reasoning: turns,
              turns,
            });
            expect(partial.usageComplete).toBe(false);
            expect(Object.hasOwn(partial, "text")).toBe(false);
            expect(partial.tool_evidence).toHaveLength(finalizer ? 1 : 0);
            const outward =
              JSON.stringify(error) +
              String(error) +
              String((error as Error).cause) +
              JSON.stringify(retries);
            for (const canary of Object.values(credentials).flatMap(Object.values))
              for (const form of [canary, encodeURIComponent(canary), JSON.stringify(canary).slice(1, -1)])
                expect(outward).not.toContain(form);
            expect(outward).not.toContain(escaped);
            expect(outward).not.toContain(store.path);
          });

test("Codex accepts a large credential-free fenced JSON response within the inspection budget", () => {
  const text = ["```json", JSON.stringify([{ body: "x".repeat(6 * 1024 * 1024) }]), "```"].join("\n");
  expect(() =>
    assertCodexResponseSecrets(
      nativeAnswer(text).message,
      codexSecretForms(["fake-access-secret"]),
      measuredUsage,
    ),
  ).not.toThrow();
});

for (const prefix of ["", '```json [{"body":"```","reason":"safe"}]```'])
  for (const suffix of ["", "\n```json\n[]\n```", "\n```json\n["]) {
    test(`Codex nested-fence JSON projection cannot hide escaped credentials behind prose quotes: ${prefix} / ${suffix}`, () => {
      const secret = "offline-nested-projection-canary";
      const escaped = Array.from(
        secret,
        (char) => `${String.fromCharCode(92)}u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
      ).join("");
      const text = ['Unfinished "quote', "```json", `[{"body":"\`\`\`","reason":"${escaped}"}]`, "```"].join(
        "\n",
      );
      let error: unknown;
      try {
        assertCodexResponseSecrets(
          nativeAnswer(text.replace("```json", `${prefix}\n\`\`\`json`) + suffix).message,
          codexSecretForms([secret]),
          measuredUsage,
        );
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(CodexTransportError);
      expect((error as CodexTransportError).code).toBe("protocol");
      expect((error as CodexTransportError).usage).toEqual(measuredUsage);
      expect(JSON.stringify(error) + String(error)).not.toContain(secret);
      expect(JSON.stringify(error) + String(error)).not.toContain(escaped);
    });
  }

test("Codex legacy fix-check JSON projection cannot hide escaped credentials behind prose quotes", () => {
  const secret = "private-legacy-canary";
  const escaped = Array.from(
    secret,
    (char) => `${String.fromCharCode(92)}u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  ).join("");
  const text = ['Unfinished "quote json', `[{"reason":"${escaped}"}]`, "```"].join("\n");
  expect(() =>
    assertCodexResponseSecrets(nativeAnswer(text).message, codexSecretForms([secret]), measuredUsage),
  ).toThrow(CodexTransportError);
});

test("Codex projection guard independently checks decoded keys and nested JSON with safe bounded failures", () => {
  const secret = "private-projection-canary";
  const escaped = Array.from(
    secret,
    (char) => `${String.fromCharCode(92)}u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  ).join("");
  for (const json of [`{"${escaped}":"safe"}`, JSON.stringify(`"${escaped}"`)]) {
    const response = nativeAnswer(['Unfinished "quote', "```json", json, "```"].join("\n"));
    let error: unknown;
    try {
      assertCodexResponseSecrets(response.message, codexSecretForms([secret]), measuredUsage);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CodexTransportError);
    expect((error as CodexTransportError).code).toBe("protocol");
    expect((error as CodexTransportError).usage).toEqual(measuredUsage);
    expect(JSON.stringify(error) + String(error)).not.toContain(secret);
    expect(JSON.stringify(error) + String(error)).not.toContain(escaped);
  }
  let nested = '"safe"';
  for (let i = 0; i < 4; i++) nested = JSON.stringify(nested);
  for (const [text, code] of [
    [nested, "protocol"],
    [JSON.stringify(Array(100_001).fill(0)), "size"],
  ] as const) {
    let error: unknown;
    try {
      assertCodexResponseSecrets(nativeAnswer(text).message, [], measuredUsage);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CodexTransportError);
    expect((error as CodexTransportError).code).toBe(code);
    expect((error as CodexTransportError).usage).toEqual(measuredUsage);
  }
  for (const text of [
    'Unfinished "quote\n```json\n[{"body":"safe"}]\n```',
    'Unfinished "quote\n```json\ninvalid JSON\n```',
  ])
    expect(() =>
      assertCodexResponseSecrets(nativeAnswer(text).message, codexSecretForms([secret]), measuredUsage),
    ).not.toThrow();
});

for (const finalizer of [false, true])
  test(`Codex authorized fixer ${finalizer ? "malicious finalizer" : "retry"} executes only one edit`, async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "revu-codex-edit-")));
    const path = join(cwd, "file.txt");
    await writeFile(path, "before\n");
    await chmod(path, 0o664);
    const writeScope: WriteScope = Object.freeze({
      root: cwd,
      maxFileBytes: MAX_FIX_FILE_BYTES,
      files: Object.freeze([
        Object.freeze({ path: "file.txt", mode: "100644" as const, permissions: 0o664 }),
      ]),
    });
    let calls = 0;
    const requests: CodexInferenceRequest[] = [];
    const { options } = await codexOptions(
      async (request) => {
        requests.push(structuredClone(request));
        calls++;
        expect(request.tools.map((tool) => tool.name)).toEqual(["read_file", "edit_file"]);
        expect(request.tools[1]?.parameters).toEqual({
          type: "object",
          properties: {
            path: { type: "string", minLength: 1 },
            old_text: { type: "string", minLength: 1 },
            new_text: { type: "string" },
          },
          required: ["path", "old_text", "new_text"],
          additionalProperties: false,
        });
        if (calls === 1)
          return nativeAnswer("", [
            {
              id: "edit",
              name: "edit_file",
              arguments: { path: "file.txt", old_text: "before", new_text: "after" },
            },
          ]);
        expect(await readFile(path, "utf8")).toBe("after\n");
        if (!finalizer && calls === 2) throw new CodexTransportError("http", measuredUsage, 503);
        if (finalizer) {
          expect(request.toolChoice).toBe("none");
          return nativeAnswer("done", [
            {
              id: "malicious",
              name: "edit_file",
              arguments: { path: "file.txt", old_text: "after", new_text: "BAD" },
            },
          ]);
        }
        return nativeAnswer("done");
      },
      { sleep: async () => {}, random: () => 0 },
    );
    const runner = new DirectRunner({ ...base, ...options });
    try {
      for (const scope of [
        undefined,
        { ...writeScope },
        Object.freeze({ ...writeScope, root: tmpdir() }),
        Object.freeze({ ...writeScope, maxFileBytes: 1 }),
      ]) {
        expect(
          await rejected(runner.run({ ...run, agent: "fixer", cwd, writeScope: scope as WriteScope })),
        ).toBeInstanceOf(Error);
      }
      expect(await rejected(runner.run({ ...run, cwd, writeScope }))).toBeInstanceOf(Error);
      expect(calls).toBe(0);
      const result = await runner.run({
        ...run,
        agent: "fixer",
        cwd,
        writeScope,
        maxTurns: finalizer ? 1 : 5,
      });
      expect(result.text).toBe("done");
      expect(await readFile(path, "utf8")).toBe("after\n");
      expect(result.tool_evidence).toHaveLength(1);
      expect(result.tool_evidence?.[0]).toMatchObject({
        name: "edit",
        status: "completed",
        input: { path: "file.txt" },
      });
      expect(requests[1]?.tools).toEqual(requests[0]?.tools);
      if (finalizer) expect(result.finalized_after_cap).toBe(true);
      else expect(requests[1]).toEqual(requests[2]);
      expect(await runner.signature("openai/gpt", "fixer")).toBeNull();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

test("slot marker failure still durably blocks later Direct tasks without finalizing exhaustion", async () => {
  let calls = 0;
  const reset = Date.now() + 60000;
  const { options, store } = await codexOptions(async () => {
    calls++;
    throw new CodexTransportError("exhausted", measuredUsage, undefined, undefined, reset);
  });
  const runner = new DirectRunner({ ...base, ...options });
  const original = Database.prototype.query;
  const fault = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
    if (sql.includes("SET classification='uncertain'")) throw new Error("offline slot marker failure");
    return original.call(this, sql);
  } as typeof original);
  let error: unknown;
  try {
    error = await rejected(runner.run(run));
  } finally {
    fault.mockRestore();
  }
  expect(fatalRunCode(error)).toBe("exhausted");
  expect((error as RunFailure).partial.usage.input).toBe(7);
  expect(await new SubscriptionCoordinator(store).cooldown()).toEqual({
    classification: "known",
    resetsAt: reset,
  });
  expect(fatalRunCode(await rejected(runner.run(run)))).toBe("exhausted");
  expect(calls).toBe(1);
});

for (const reactive of [false, true])
  for (const outcome of ["failure", "late-success"] as const)
    test(`${reactive ? "reactive" : "proactive"} dispatched refresh ${outcome} across deadline is fatal`, async () => {
      let calls = 0;
      let refreshes = 0;
      const { options, store } = await codexOptions(
        async () => {
          calls++;
          if (calls === 1) {
            if (!reactive)
              await store.write({ access: "old", refresh: "old-refresh", expires: Date.now() + 100 });
            return nativeAnswer("", [{ id: "c|i", name: "read_file", arguments: { path: "README.md" } }]);
          }
          if (reactive && calls === 2) throw new CodexTransportError("auth", measuredUsage);
          return nativeAnswer();
        },
        {
          codexOAuth: async (oauthOptions) => {
            refreshes++;
            if (refreshes > 1)
              return { access: "rotated", refresh: "refresh", expires: Date.now() + 3600000 };
            await new Promise<void>((resolve) => {
              if (oauthOptions.signal?.aborted) resolve();
              else oauthOptions.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            await Bun.sleep(25);
            if (outcome === "failure") throw new Error("offline refresh failure");
            return { access: "rotated", refresh: "refresh", expires: Date.now() + 3600000 };
          },
        },
      );
      const error = (await rejected(
        new DirectRunner({ ...base, ...options }).run({ ...run, timeoutMs: 2000 }),
      )) as RunFailure;
      expect(error).toBeInstanceOf(RunFailure);
      expect(fatalRunCode(error)).toBe("auth");
      expect(refreshes).toBe(1);
      expect(calls).toBe(reactive ? 2 : 1);
      expect(error.partial.usage).toMatchObject({
        input: reactive ? 14 : 7,
        output: reactive ? 4 : 2,
        cache_read: reactive ? 6 : 3,
        reasoning: reactive ? 2 : 1,
        turns: reactive ? 2 : 1,
      });
    });

for (const code of ["http", "abort", "auth"] as const)
  for (const finalizeOnLimit of [false, true])
    test(`measured ${code} respects cap with finalization ${finalizeOnLimit}`, async () => {
      const requests: CodexInferenceRequest[] = [];
      const { options } = await codexOptions(
        async (request, requestOptions) => {
          requests.push(structuredClone(request));
          if (requests.length > 1) return nativeAnswer();
          if (code === "abort")
            await new Promise<void>((resolve) =>
              requestOptions?.signal?.addEventListener("abort", () => resolve(), { once: true }),
            );
          throw new CodexTransportError(code, measuredUsage, code === "http" ? 503 : undefined);
        },
        {
          random: () => 0,
          codexOAuth: async () => ({ access: "rotated", refresh: "refresh", expires: Date.now() + 3600000 }),
        },
      );
      const sub = options.endpoints.sub;
      if (sub?.transport !== "openai-codex") throw new Error("invalid fixture");
      const runner = new DirectRunner({
        ...base,
        ...options,
        endpoints: { sub: { ...sub, request_timeout_ms: 30 } },
      });
      const pending = runner.run({ ...run, maxTurns: 1, finalizeOnLimit });
      if (finalizeOnLimit) {
        const result = await pending;
        expect(result.finalized_after_cap).toBe(true);
        expect(result.usage.turns).toBe(2);
        expect(requests).toHaveLength(2);
        expect(requests[1]?.toolChoice).toBe("none");
      } else {
        const error = (await rejected(pending)) as RunFailure;
        expect(error).toBeInstanceOf(RunFailure);
        expect(error.partial.usage.turns).toBe(1);
        expect(error.partial.steps).toBe(1);
        expect(requests).toHaveLength(1);
      }
    });

test("auth lock cancellation permits fresh-deadline timeout finalization", async () => {
  const requests: CodexInferenceRequest[] = [];
  const { options, store } = await codexOptions(async (request) => {
    requests.push(request);
    return nativeAnswer();
  });
  let enter!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const held = withCodexAuthLock(store, async () => {
    enter();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  });
  await ready;
  const pending = new DirectRunner({ ...base, ...options }).run({ ...run, timeoutMs: 100 });
  await Bun.sleep(180);
  release();
  await held;
  const result = await pending;
  expect(result.timed_out).toBe(true);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.toolChoice).toBe("none");
  expect(result.usage.turns).toBe(1);
});

test("second authentication rejection remains fatal across deadline drain", async () => {
  let calls = 0;
  let refreshes = 0;
  const { options } = await codexOptions(
    async (_request, requestOptions) => {
      if (++calls > 2) return nativeAnswer();
      if (calls === 2) {
        await new Promise<void>((resolve) =>
          requestOptions?.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        await Bun.sleep(25);
      }
      throw new CodexTransportError("auth", measuredUsage);
    },
    {
      codexOAuth: async () => ({
        access: `rotated-${++refreshes}`,
        refresh: "refresh",
        expires: Date.now() + 3600000,
      }),
    },
  );
  const error = (await rejected(
    new DirectRunner({ ...base, ...options }).run({ ...run, timeoutMs: 200 }),
  )) as RunFailure;
  expect(error).toBeInstanceOf(RunFailure);
  expect(fatalRunCode(error)).toBe("auth");
  expect(calls).toBe(2);
  expect(refreshes).toBe(1);
  expect(error.partial.usage).toMatchObject({ input: 14, output: 4, cache_read: 6, reasoning: 2, turns: 2 });
});

test("Codex native continuation preserves reasoning, text signatures, composite IDs and disabled finalizer tools", async () => {
  const requests: CodexInferenceRequest[] = [];
  const { options } = await codexOptions(async (request) => {
    requests.push(structuredClone(request));
    const response = nativeAnswer(requests.length === 1 ? "" : "[]", [
      { id: "call_1|fc_1", name: "read_file", arguments: { path: "src/runner/runner.ts" } },
    ]);
    response.message.content.unshift({
      type: "thinking",
      thinking: "opaque",
      thinkingSignature: JSON.stringify({
        type: "reasoning",
        id: "rs_1",
        encrypted_content: "ciphertext",
        summary: [],
      }),
    });
    return response;
  });
  const result = await new DirectRunner({ ...base, ...options }).run({ ...run, maxTurns: 1 });
  expect(requests).toHaveLength(2);
  expect(requests[0]?.instructions).toBe(base.registry.reviewer.prompt);
  expect(requests[0]?.messages).toMatchObject([{ role: "user", content: "[]" }]);
  expect(requests[1]?.messages[1]).toMatchObject({
    role: "assistant",
    content: [
      { type: "thinking", thinkingSignature: expect.stringContaining("ciphertext") },
      { type: "text", textSignature: "msg_1" },
      { type: "toolCall", id: "call_1|fc_1" },
    ],
  });
  expect(requests[1]?.messages[2]).toMatchObject({
    role: "toolResult",
    toolCallId: "call_1|fc_1",
    toolName: "read_file",
    isError: false,
  });
  expect(requests[1]?.tools).toEqual(requests[0]?.tools);
  expect(requests[1]?.toolChoice).toBe("none");
  expect(requests[1]?.sessionId).toBe("affinity");
  expect(requests[1]?.reasoningEffort).toBe("medium");
  expect(result.tool_evidence).toHaveLength(1);
  expect(result.usage).toMatchObject({ input: 14, cache_read: 6, output: 4, reasoning: 2, turns: 2 });
  expect(result.usageComplete).toBe(false);
  expect(result.cost_reported).toBeUndefined();
  expectApplicationPrompt(result, run.prompt);
});

for (const code of ["exhausted", "quota_uncertain", "policy", "redirect", "protocol", "size"] as const) {
  test(`Codex terminal ${code} skips retry/finalizer and retains safe partial usage`, async () => {
    let calls = 0;
    const { options, store } = await codexOptions(async () => {
      calls++;
      throw new CodexTransportError(code, measuredUsage);
    });
    const runner = new DirectRunner({ ...base, ...options });
    const error = await rejected(runner.run({ ...run, maxTurns: 1 }));
    expect(error).toBeInstanceOf(RunFailure);
    expectRunFailureShape(error);
    expect(fatalRunCode(error)).toBe(code === "exhausted" || code === "quota_uncertain" ? code : "policy");
    expect(calls).toBe(1);
    expect((error as RunFailure).partial.usage).toMatchObject({
      input: 7,
      output: 2,
      reasoning: 1,
      cache_read: 3,
    });
    const serialized = JSON.stringify(error) + String(error) + String((error as Error).cause);
    for (const secret of ["fake-access-secret", "fake-refresh-secret", "fake-account-secret", store.path])
      expect(serialized).not.toContain(secret);
    if (code === "exhausted" || code === "quota_uncertain") {
      expect(await new SubscriptionCoordinator(store).cooldown()).toMatchObject({
        classification: code === "exhausted" ? "known" : "uncertain",
      });
      await rejected(runner.run(run));
      expect(calls).toBe(1);
    }
  });
}

test("Codex performs early refresh and one generation-aware reactive refresh per task", async () => {
  let calls = 0;
  let refreshes = 0;
  const tokens: string[] = [];
  const { options, store } = await codexOptions(
    async (request) => {
      tokens.push(request.accessToken);
      if (calls++ < 2) throw new CodexTransportError("auth");
      return nativeAnswer();
    },
    {
      codexOAuth: async () => ({
        access: `rotated-${++refreshes}`,
        refresh: "rotated-refresh",
        expires: Date.now() + 3600000,
      }),
    },
  );
  await store.write({ access: "old-access", refresh: "old-refresh", expires: Date.now() + 100 });
  const error = await rejected(new DirectRunner({ ...base, ...options }).run(run));
  expect(fatalRunCode(error)).toBe("auth");
  expect((error as Error).message).toContain("ChatGPT login expired");
  expect(refreshes).toBe(2);
  expect(tokens).toEqual(["rotated-1", "rotated-2"]);
  expect(calls).toBe(2);
});
test("terminal Codex policy failure wins over an expired request deadline", async () => {
  let calls = 0;
  const { options } = await codexOptions(async (_request, requestOptions) => {
    calls++;
    if (calls > 1) return nativeAnswer();
    await new Promise<void>((resolve) => {
      requestOptions?.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    throw new CodexTransportError("policy", measuredUsage);
  });
  const error = await rejected(new DirectRunner({ ...base, ...options }).run({ ...run, timeoutMs: 150 }));
  expect(fatalRunCode(error)).toBe("policy");
  expect(calls).toBe(1);
});

test("Codex bounded transient retries preserve failure usage and safe telemetry", async () => {
  let calls = 0;
  const retries: unknown[] = [];
  const waits: number[] = [];
  const { options } = await codexOptions(
    async () => {
      if (calls++ === 0) throw new CodexTransportError("rate_limit", undefined, 429, 1);
      if (calls === 2) throw new CodexTransportError("http", measuredUsage, 503);
      return nativeAnswer();
    },
    {
      random: () => 0,
      sleep: async (ms) => {
        waits.push(ms);
      },
    },
  );
  const result = await new DirectRunner({ ...base, ...options }).run({
    ...run,
    telemetry: { onRetry: (e) => retries.push(e) },
  });
  expect(calls).toBe(3);
  expect(waits).toEqual([1]);
  expect(result.usage.input).toBe(14);
  expect(retries).toHaveLength(2);
  expect(JSON.stringify(retries)).not.toContain("secret");
});

for (const nested of [false, true]) {
  for (const recover of [false, true]) {
    test(`Codex provider SSE server_error ${nested ? "response.failed" : "error"}${recover ? " recovers" : " respects retry cap"}`, async () => {
      let calls = 0;
      let refreshes = 0;
      const retries: unknown[] = [];
      const waits: number[] = [];
      const requests: CodexInferenceRequest[] = [];
      const { options, store } = await codexOptions(
        async (request) => {
          requests.push(structuredClone(request));
          calls++;
          if (recover && calls === 2) return nativeAnswer();
          const raw = new CodexRawResponse(request.tools.map((tool) => tool.name));
          const error = { code: "server_error", message: "private-upstream-canary" };
          const events = [
            {
              type: "response.created",
              response: {
                usage: {
                  input_tokens: 10,
                  input_tokens_details: { cached_tokens: 3, cache_write_tokens: 0 },
                  output_tokens: 3,
                  output_tokens_details: { reasoning_tokens: 1 },
                },
              },
            },
            nested
              ? { type: "response.failed", response: { status: "failed", error } }
              : { type: "error", ...error },
          ];
          await raw
            .wrap(new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")))
            .text();
          throw new Error("expected SSE failure");
        },
        {
          random: () => 0.5,
          sleep: async (ms) => {
            waits.push(ms);
          },
          codexOAuth: async () => {
            refreshes++;
            throw new Error("unexpected refresh");
          },
        },
      );
      const pending = new DirectRunner({ ...base, ...options }).run({
        ...run,
        timeoutMs: 10000,
        telemetry: { onRetry: (event) => retries.push(event) },
      });
      const result = recover ? await pending : ((await rejected(pending)) as RunFailure).partial;
      expect(calls).toBe(recover ? 2 : 4);
      expect(retries).toHaveLength(recover ? 1 : 3);
      expect(waits).toEqual(recover ? [500] : [500, 1000, 2000]);
      expect(refreshes).toBe(0);
      expect(await new SubscriptionCoordinator(store).cooldown()).toBeNull();
      expect(result.usage).toMatchObject({
        input: recover ? 14 : 28,
        cache_read: recover ? 6 : 12,
        output: recover ? 4 : 8,
        reasoning: recover ? 2 : 4,
      });
      expect(result.usageComplete).toBe(false);
      expect(result.cost_reported).toBeUndefined();
      expect(requests.every((request) => request.toolChoice === "auto")).toBe(true);
      expect(
        requests.every(
          (request) => JSON.stringify(request.messages) === JSON.stringify(requests[0]?.messages),
        ),
      ).toBe(true);
      expect(result.tool_evidence ?? []).toHaveLength(0);
      expect(JSON.stringify(result) + JSON.stringify(retries)).not.toContain("private-upstream-canary");
      if (recover) expect((await pending).text).toBe("[]");
    });
  }
}

test("Codex provider SSE transient retries cannot exceed the task deadline", async () => {
  let calls = 0;
  const waits: number[] = [];
  const { options } = await codexOptions(
    async () => {
      calls++;
      throw classifyCodexError(undefined, { type: "error", code: "server_error" }, "1", measuredUsage);
    },
    {
      random: () => 0,
      sleep: async (ms) => {
        waits.push(ms);
      },
    },
  );
  const error = await rejected(new DirectRunner({ ...base, ...options }).run({ ...run, timeoutMs: 500 }));
  expect(calls).toBe(1);
  expect(waits).toEqual([]);
  expect((error as RunFailure).partial.usage.input).toBe(7);
});
test("Codex sandbox, ignore, budgets and evidence remain Direct-owned", async () => {
  const requests: CodexInferenceRequest[] = [];
  const { options, store } = await codexOptions(async (request) => {
    requests.push(structuredClone(request));
    if (requests.length > 1)
      return nativeAnswer("[]", [
        { id: "ignored-final", name: "read_file", arguments: { path: "README.md" } },
      ]);
    return nativeAnswer("", [
      { id: "outside", name: "read_file", arguments: { path: store.path } },
      { id: "ignored", name: "read_file", arguments: { path: "src/runner/runner.ts" } },
      { id: "read", name: "read_file", arguments: { path: "README.md" } },
    ]);
  });
  const result = await new DirectRunner({
    ...base,
    ...options,
    policy: normalizeToolPolicy({ ignore: ["src/runner/runner.ts"] }),
  }).run({ ...run, toolBudget: 6 });
  expect(requests).toHaveLength(2);
  expect(requests[1]?.toolChoice).toBe("none");
  const finalRequest = requests[1];
  if (!finalRequest) throw new Error("missing finalizer request");
  const outputs = finalRequest.messages.filter((m) => m.role === "toolResult");
  expect(outputs).toHaveLength(3);
  expect(outputs[0]).toMatchObject({ isError: true });
  expect(outputs[1]).toMatchObject({ isError: true });
  expect(outputs[2]).toMatchObject({ isError: true });
  expect(JSON.stringify(outputs[2])).toContain("budget exhausted");
  expect(result.tool_evidence?.map((e) => e.name)).toEqual(["read", "read"]);
  expect(result.finalized_after_cap).toBe(true);
  expect(JSON.stringify(outputs)).not.toContain("fake-access-secret");
});

test("Codex unoffered native calls stop before any accumulated tool executes", async () => {
  let calls = 0;
  const { options } = await codexOptions(async () => {
    if (++calls > 1) return nativeAnswer();
    return nativeAnswer("", [
      { id: "first|one", name: "read_file", arguments: { path: "README.md" } },
      { id: "second|two", name: "web_search", arguments: {} },
    ]);
  });
  const error = await rejected(new DirectRunner({ ...base, ...options }).run(run));
  expect(fatalRunCode(error)).toBe("policy");
  expect(calls).toBe(1);
  expect((error as RunFailure).partial.tool_evidence).toEqual([]);
});

test("Codex route and write-authority refusals are fatal before credentials or inference", async () => {
  let calls = 0;
  const { options } = await codexOptions(async () => {
    calls++;
    return nativeAnswer();
  });
  for (const [runner, agent] of [
    [new DirectRunner({ ...base, ...options, context: { kind: "hosted" } }), "reviewer"],
    [new DirectRunner({ ...base, ...options }), "fixer"],
  ] as const) {
    const error = await rejected(runner.run({ ...run, agent }));
    expect(fatalRunCode(error)).toBe("policy");
    expect((error as RunFailure).partial.steps).toBe(0);
  }
  expect(calls).toBe(0);
});

test("Codex signatures exclude credentials, accounts and auth paths across rotation", async () => {
  const { options, store } = await codexOptions(async () => nativeAnswer());
  const runner = new DirectRunner({ ...base, ...options });
  const before = await runner.signature(run.model, run.agent);
  expect(before).not.toBeNull();
  await store.write({
    access: "new-access-secret",
    refresh: "new-refresh-secret",
    accountId: "new-account-secret",
    expires: Date.now() + 3600000,
  });
  expect(await runner.signature(run.model, run.agent)).toBe(before);
  await store.logout();
  expect(await runner.signature(run.model, run.agent)).toBe(before);
});

test("Codex successful reactive refresh is observable and preserves the native conversation", async () => {
  let calls = 0;
  let refreshes = 0;
  const requests: CodexInferenceRequest[] = [];
  const retries: string[] = [];
  const { options } = await codexOptions(
    async (request) => {
      requests.push(structuredClone(request));
      if (++calls === 1)
        return nativeAnswer("", [{ id: "c|i", name: "read_file", arguments: { path: "README.md" } }]);
      if (calls === 2) throw new CodexTransportError("auth");
      return nativeAnswer();
    },
    {
      codexOAuth: async () => {
        refreshes++;
        return {
          access: "rotated-access-secret",
          refresh: "rotated-refresh-secret",
          expires: Date.now() + 3600000,
        };
      },
    },
  );
  const result = await new DirectRunner({ ...base, ...options }).run({
    ...run,
    telemetry: { onRetry: (e) => retries.push(e.reason) },
  });
  expect(refreshes).toBe(1);
  expect(calls).toBe(3);
  expect(requests).toHaveLength(3);
  expect(requests[2]?.messages).toEqual(requests[1]?.messages);
  expect(result.usage.input).toBe(14);
  expect(retries).toEqual(["authentication refresh"]);
});

test("Codex rotated and previous secrets never cross the response/partial boundary", async () => {
  let calls = 0;
  const { options } = await codexOptions(
    async () => {
      if (++calls === 1) throw new CodexTransportError("auth");
      return nativeAnswer("fake-access-secret");
    },
    {
      codexOAuth: async () => ({
        access: "rotated-access-secret",
        refresh: "rotated-refresh-secret",
        expires: Date.now() + 3600000,
      }),
    },
  );
  const error = await rejected(new DirectRunner({ ...base, ...options }).run(run));
  expect(fatalRunCode(error)).toBe("policy");
  expect(JSON.stringify(error) + String(error)).not.toContain("fake-access-secret");
  expect((error as RunFailure).partial.usage.input).toBe(7);
});

test("Codex admission deadline and caller cancellation dispatch no request while capacity is held", async () => {
  let calls = 0;
  const { options, store } = await codexOptions(async () => {
    calls++;
    return nativeAnswer();
  });
  let release!: () => void;
  let enter!: () => void;
  const ready = new Promise<void>((r) => {
    enter = r;
  });
  const coordinator = new SubscriptionCoordinator(store, 1);
  const held = coordinator.withRequest(async () => {
    enter();
    await new Promise<void>((r) => {
      release = r;
    });
  });
  await ready;
  const sub = options.endpoints.sub;
  if (sub?.transport !== "openai-codex") throw new Error("invalid fixture");
  const runner = new DirectRunner({
    ...base,
    ...options,
    endpoints: { sub: { ...sub, max_concurrency: 1 } },
  });
  try {
    const error = await rejected(runner.run({ ...run, timeoutMs: 30, finalizeOnLimit: false }));
    expect((error as RunFailure).partial.timed_out).toBe(true);
    expect(calls).toBe(0);
    const controller = new AbortController();
    const pending = runner.run({ ...run, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ message: "direct runner aborted" });
    expect(calls).toBe(0);
  } finally {
    release();
    await held;
  }
});
