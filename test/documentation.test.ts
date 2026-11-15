import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Context7DocumentationProvider,
  type PublicPackageReference,
  collectPublicPackageInventory,
  probeContext7,
} from "../src/documentation.ts";

const lock = (version: 2 | 3, packages: Record<string, unknown>) => ({ lockfileVersion: version, packages });
function withLock(body: string, approved = new Set(["react"])) {
  const root = mkdtempSync(join(tmpdir(), "revu-documentation-"));
  try {
    writeFileSync(join(root, "package-lock.json"), body);
    return collectPublicPackageInventory(root, approved);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}
function inventory(version: 2 | 3, packages: Record<string, unknown>, approved?: Set<string>) {
  return withLock(JSON.stringify(lock(version, packages)), approved);
}
const packageEntry = (version = "19.0.0", name = "react") => ({
  version,
  resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
});
const pkg = () => {
  const reference = inventory(3, { "node_modules/react": packageEntry() }).resolve("react");
  if (!reference) throw new Error("fixture package must be issued");
  return reference;
};
const lib = {
  results: [{ id: "/npm/react", title: "untrusted React", state: "finalized", versions: ["19.0.0"] }],
};
const code = (codeId: unknown, ...codeList: unknown[]) => ({ codeId, codeList });
const info = (pageId: unknown, content: unknown) => ({ pageId, content });
const context = (codeSnippets: unknown[] = [], infoSnippets: unknown[] = []) => ({
  codeSnippets,
  infoSnippets,
});
const response = (x: unknown, s = 200) => new Response(JSON.stringify(x), { status: s });
const request = (id = "one", api = "useState", packageRef = pkg()) => ({
  claim_id: id,
  package: packageRef,
  api,
});
function provider(r: Response[], calls: URL[] = []) {
  return {
    calls,
    value: new Context7DocumentationProvider({
      enabled: true,
      apiKey: "key",
      fetch: async (u) => {
        calls.push(new URL(u));
        return r.shift() ?? response({}, 500);
      },
    }),
  };
}

test("collects exact public package-lock v2 and v3 entries", () => {
  for (const version of [2, 3] as const) {
    const reference = inventory(version, { "node_modules/react": packageEntry() }).resolve("react", "19.0.0");
    expect(reference).toBeDefined();
    expect(Object.isFrozen(reference)).toBe(true);
  }
});
test("does not inventory unapproved packages", () => {
  const result = inventory(3, { "node_modules/react": packageEntry() }, new Set(["vue"]));
  expect(result.status).toBe("complete");
  expect(result.resolve("react")).toBeUndefined();
});
test("rejects fabricated and cloned references", async () => {
  const reference = pkg();
  const fake = {} as PublicPackageReference;
  const clone = { ...reference } as PublicPackageReference;
  expect((await provider([]).value.lookup(request("fake", "useState", fake))).status).toBe("unavailable");
  expect((await provider([]).value.lookup(request("clone", "useState", clone))).status).toBe("unavailable");
});
test("rejects package-lock symlink escapes and oversized locks", () => {
  const root = mkdtempSync(join(tmpdir(), "revu-documentation-"));
  const outside = mkdtempSync(join(tmpdir(), "revu-documentation-"));
  try {
    writeFileSync(join(outside, "package-lock.json"), JSON.stringify(lock(3, {})));
    symlinkSync(join(outside, "package-lock.json"), join(root, "package-lock.json"));
    expect(collectPublicPackageInventory(root, new Set()).status).toBe("unavailable");
  } finally {
    rmSync(root, { force: true, recursive: true });
    rmSync(outside, { force: true, recursive: true });
  }
  expect(withLock(" ".repeat(2 * 1024 * 1024 + 1)).status).toBe("unavailable");
});
test("rejects unsupported lockfiles and ambiguous versions", () => {
  expect(withLock(JSON.stringify({ lockfileVersion: 1, packages: {} })).status).toBe("unavailable");
  const result = inventory(3, {
    "node_modules/react": packageEntry("19.0.0"),
    "node_modules/other/node_modules/react": packageEntry("18.0.0"),
  });
  expect(result.resolve("react")).toBeUndefined();
  expect(result.resolve("react", "18.0.0")).toBeDefined();
});
test("skips links, workspaces, local, git, aliases, scoped, and encoded provenance", () => {
  const result = inventory(
    3,
    {
      "": { name: "root" },
      "node_modules/react": { link: true },
      "node_modules/linked": { version: "1.0.0", resolved: "file:../linked" },
      "node_modules/react-dom": { version: "1.0.0", resolved: "git+https://example.test/react-dom.git" },
      "node_modules/alias": { version: "1.0.0", resolved: "npm:react@1.0.0" },
      "node_modules/missing": {},
      "node_modules/range": {
        version: "^1.0.0",
        resolved: "https://registry.npmjs.org/range/-/range-1.0.0.tgz",
      },
      "node_modules/@scope/private": {
        version: "1.0.0",
        resolved: "https://registry.npmjs.org/private/-/private-1.0.0.tgz",
      },
      "node_modules/react/node_modules/react": {
        version: "19.0.0",
        resolved: "https://registry.npmjs.org/react/-/react-19.0.0%2Etgz",
      },
    },
    new Set(["react", "linked", "react-dom", "alias", "missing", "range"]),
  );
  expect(result.status).toBe("partial");
  expect(result.resolve("react")).toBeUndefined();
  expect(result.resolve("linked")).toBeUndefined();
  expect(result.resolve("react-dom")).toBeUndefined();
  expect(result.resolve("alias")).toBeUndefined();
  expect(result.resolve("missing")).toBeUndefined();
  expect(result.resolve("range")).toBeUndefined();
});

test("accepts only canonical unscoped Context7 package IDs", async () => {
  for (const id of ["/npm/react", "/packages/react", "/npm/%72eact"]) {
    const p = provider([
      response({ results: [{ id, title: "misleading title", state: "finalized", versions: ["19.0.0"] }] }),
      response(context([code("id", { code: "x" })])),
    ]);
    const result = await p.value.lookup(request());
    expect(result.status).toBe("ok");
    expect(p.calls[1]?.searchParams.get("libraryId")).toBe(`/${id.split("/")[1]}/react/19.0.0`);
  }
});

test("rejects untrusted Context7 library identities before context", async () => {
  const item = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    title: "react",
    state: "finalized",
    versions: ["19.0.0"],
    ...extra,
  });
  const rejected = [
    item("/npm/vue"),
    item("evil/npm/react"),
    item("../npm/react"),
    item("/github/react"),
    item("/web/react"),
    item("/npm/@scope/react"),
    item("/npm/%40scope%2Freact"),
    item("/npm/react@19.0.0"),
    item("/npm/%2572eact"),
    item("/npm/%"),
    item("/npm/%2E%2E"),
    item("/npm/react%2Fchild"),
    item("/npm/react%5Cchild"),
    item("/Npm/react"),
    item("/npm/react?x"),
    item("/npm/react#x"),
    item("/npm/react/"),
    item("/npm/react\u0000"),
    item("/npm/react", { state: "draft" }),
    item("/npm/react", { versions: [] }),
    item("/npm/react", { title: "x".repeat(501) }),
  ];
  for (const result of rejected) {
    const p = provider([response({ results: [result] })]);
    expect((await p.value.lookup(request())).status).toBe("unavailable");
    expect(p.calls).toHaveLength(1);
  }
  const duplicate = provider([
    response({
      results: [{ ...lib.results[0] }, { ...lib.results[0], id: "/npm/%72eact", title: "other title" }],
    }),
  ]);
  expect((await duplicate.value.lookup(request())).status).toBe("ambiguous");
  expect(duplicate.calls).toHaveLength(1);
  const malformed = provider([response({ results: [{}] })]);
  expect((await malformed.value.lookup(request())).status).toBe("malformed");
  expect(malformed.calls).toHaveLength(1);
});
test("parses official code-only snippets with parent codeId", async () => {
  const p = provider([
    response(lib),
    response(context([code("opaque#one", { code: "first" }), code("opaque#two", { code: "second" })])),
  ]);
  const r = await p.value.lookup(request());
  expect(r.status).toBe("ok");
  if (r.status === "ok") {
    expect(r.evidence.map((e) => e.excerpt)).toEqual(["first", "second"]);
    expect(r.evidence.map((e) => e.source_id)[0]).not.toBe(r.evidence.map((e) => e.source_id)[1]);
    expect(p.calls[1]?.searchParams.get("query")).toBe("API reference for useState");
  }
});
test("parses official info-only and mixed snippets in source order", async () => {
  const input = context([code("code-id", { code: "code" })], [info("page-id", "info")]);
  const r = await provider([response(lib), response(input)]).value.lookup(request());
  expect(r.status).toBe("ok");
  if (r.status === "ok") expect(r.evidence.map((e) => e.excerpt)).toEqual(["code", "info"]);
  const only = await provider([response(lib), response(context([], [info("page-id", "info")]))]).value.lookup(
    request(),
  );
  expect(only.status).toBe("ok");
});
test("dedupes exact snippets and reports deterministic omissions", async () => {
  const input = context(
    [code("a", { code: "one" }, { code: "one" }, { code: "two" }, { code: "three" }, { code: "four" })],
    [info(undefined, "missing"), info("x".repeat(501), "oversized")],
  );
  const r = await provider([response(lib), response(input)]).value.lookup(request());
  expect(r.status).toBe("ok");
  if (r.status === "ok") {
    expect(r.evidence.map((e) => e.excerpt)).toEqual(["one", "two", "three"]);
    expect(r.omitted).toBe(2);
    expect(r.unusable).toBe(2);
  }
});
test("dedupes sanitized evidence identity before caps", async () => {
  const r = await provider([
    response(lib),
    response(
      context([
        code("same", { code: "token=one" }, { code: "token=two" }),
        code("other", { code: "token=three" }),
      ]),
    ),
  ]).value.lookup(request());
  expect(r.status).toBe("ok");
  if (r.status === "ok") {
    expect(r.evidence).toHaveLength(2);
    expect(r.evidence[0]?.source_id).not.toBe(r.evidence[1]?.source_id);
    expect(r.omitted).toBe(1);
    expect(r.unusable).toBe(0);
  }
});
test("counts clipping collisions as omissions", async () => {
  const prefix = "a".repeat(12 * 1024);
  const r = await provider([
    response(lib),
    response(context([code("same", { code: `${prefix}x` }, { code: `${prefix}y` })])),
  ]).value.lookup(request());
  expect(r.status).toBe("ok");
  if (r.status === "ok") {
    expect(r.evidence).toHaveLength(1);
    expect(r.omitted).toBe(1);
    expect(r.unusable).toBe(0);
  }
});
test("redacts all result-visible secrets and URLs before hashing", async () => {
  const apiKey = "actual-api-key";
  const input = context([
    code("opaque-source-id", {
      code: [
        apiKey,
        "https://url.test/x",
        '{"api_key":"' + "json" + '-sentinel"}',
        "token=" + "token" + "-sentinel",
      ].join(" "),
    }),
  ]);
  const responses = [response(lib), response(input)];
  const safe = await new Context7DocumentationProvider({
    enabled: true,
    apiKey,
    fetch: async () => responses.shift() ?? response({}, 500),
  }).lookup(request());
  expect(safe.status).toBe("ok");
  const serialized = JSON.stringify(safe);
  for (const sentinel of [
    apiKey,
    "json-sentinel",
    "token-sentinel",
    "https://source.test",
    "https://url.test",
  ])
    expect(serialized).not.toContain(sentinel);
  if (safe.status === "ok") {
    expect(Object.keys(safe.evidence[0]).sort()).toEqual([
      "content_sha256",
      "evidence_id",
      "excerpt",
      "library_id",
      "retrieved_at",
      "source_id",
      "version",
    ]);
    expect(safe.evidence[0].excerpt).toContain("[REDACTED:SECRET]");
  }
});
test("truncates UTF-8 safely within the aggregate evidence budget", async () => {
  const content = `${"a".repeat(12_286)}🙂`;
  const r = await provider([response(lib), response(context([code("id", { code: content })]))]).value.lookup(
    request(),
  );
  expect(r.status).toBe("ok");
  if (r.status === "ok") {
    expect(Buffer.byteLength(r.evidence[0].excerpt)).toBeLessThanOrEqual(12 * 1024);
    expect(r.evidence[0].excerpt).not.toContain("�");
  }
});
test("does not retain empty UTF-8-clipped evidence", async () => {
  const r = await provider([
    response(lib),
    response(context([code("first", { code: "a".repeat(12 * 1024 - 1) }), code("second", { code: "🙂" })])),
  ]).value.lookup(request());
  expect(r.status).toBe("ok");
  if (r.status === "ok") {
    expect(r.evidence).toHaveLength(1);
    expect(r.evidence[0]?.excerpt).not.toBe("");
    expect(r.unusable).toBe(1);
    expect(r.omitted).toBe(0);
  }
});
test("uses fixed trusted React probe", async () => {
  const calls: URL[] = [];
  await probeContext7({
    enabled: true,
    apiKey: "key",
    fetch: async (u) => {
      calls.push(new URL(u));
      return response(calls.length === 1 ? lib : context([code("id", { code: "x" })]));
    },
  });
  expect(calls.find((u) => u.pathname.endsWith("/libs/search"))?.searchParams.get("libraryName")).toBe(
    "react",
  );
  expect(calls.find((u) => u.pathname.endsWith("/context"))?.searchParams.get("query")).toBe(
    "API reference for probe",
  );
});
test("dedupes claims", async () => {
  let resolve = (_response: Response): void => {
    throw new Error("deferred response unresolved");
  };
  const gate = new Promise<Response>((done) => {
    resolve = done;
  });
  const p = new Context7DocumentationProvider({ enabled: true, apiKey: "k", fetch: async () => await gate });
  const a = p.lookup(request("a"));
  const b = p.lookup(request("b"));
  resolve(response(lib));
  const [x, y] = await Promise.all([a, b]);
  expect(x.requests.attempted + y.requests.attempted).toBe(2);
  expect(y.requests.deduped).toBe(1);
});

test("dedupes concurrent failed requests and retries later claims", async () => {
  const cases = [
    { status: "rate_limited", replies: [response(lib), response({}, 429)], attempts: 2 },
    { status: "malformed", replies: [response(lib), response(context())], attempts: 2 },
    { status: "unavailable", replies: [response({}, 500)], attempts: 1 },
  ] as const;
  for (const { status, replies, attempts } of cases) {
    const p = provider([...replies, response(lib), response(context([code("id", { code: "x" })]))]);
    const [first, shared] = await Promise.all([
      p.value.lookup(request("first")),
      p.value.lookup(request("shared")),
    ]);
    expect([first.status, shared.status]).toEqual([status, status]);
    expect([first.requests, shared.requests]).toEqual([
      { attempted: attempts, deduped: 0 },
      { attempted: 0, deduped: 1 },
    ]);
    expect(p.calls).toHaveLength(attempts);
    expect(await p.value.lookup(request("retry"))).toMatchObject({
      status: "ok",
      requests: { attempted: 2, deduped: 0 },
    });
    expect(p.calls).toHaveLength(attempts + 2);
  }
});
test("uses strict API-specific request identity", async () => {
  const p = provider([
    response(lib),
    response(context([code("one", { code: "one" })])),
    response(lib),
    response(context([code("two", { code: "two" })])),
  ]);
  const first = await p.value.lookup(request("first", "useState"));
  const same = await p.value.lookup(request("same", "useState"));
  const second = await p.value.lookup(request("second", "useEffect"));
  const invalid = await p.value.lookup(request("invalid", " useState"));
  const oversized = await p.value.lookup(request("oversized", "a".repeat(500)));
  expect([first.status, same.status, second.status]).toEqual(["ok", "ok", "ok"]);
  expect(same.requests).toEqual({ attempted: 0, deduped: 1 });
  expect([invalid.status, oversized.status]).toEqual(["unavailable", "unavailable"]);
  expect(
    p.calls
      .filter((call) => call.pathname.endsWith("/context"))
      .map((call) => call.searchParams.get("query")),
  ).toEqual(["API reference for useState", "API reference for useEffect"]);
});
test("aborts before fetch", async () => {
  const c = new AbortController();
  c.abort();
  let n = 0;
  const p = new Context7DocumentationProvider({
    enabled: true,
    apiKey: "k",
    signal: c.signal,
    fetch: async () => {
      n++;
      return response(lib);
    },
  });
  expect((await p.lookup(request())).status).toBe("timeout");
  expect(n).toBe(0);
});

const complete = (u: URL) =>
  u.pathname.endsWith("/libs/search") ? response(lib) : response(context([code("id", { code: "x" })]));

test("reserves two requests for distinct approved identities and dedupes API claims", async () => {
  const names = Array.from({ length: 61 }, (_, index) => `pkg${index}`);
  const packages = Object.fromEntries(
    names.map((name) => [
      `node_modules/${name}`,
      { version: "1.0.0", resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz` },
    ]),
  );
  const references = inventory(3, packages, new Set(names));
  let calls = 0;
  const p = new Context7DocumentationProvider({
    enabled: true,
    apiKey: "k",
    fetch: async (u) => {
      calls++;
      const url = new URL(u);
      const name = url.searchParams.get("libraryName");
      return url.pathname.endsWith("/libs/search")
        ? response({
            results: [{ id: `/npm/${name}`, title: name, state: "finalized", versions: ["1.0.0"] }],
          })
        : response(context([code("id", { code: "x" })]));
    },
  });
  const results = await Promise.all(
    names.map((name, index) => {
      const reference = references.resolve(name, "1.0.0");
      if (!reference) throw new Error("fixture package must be issued");
      return p.lookup(request(`claim-${index}`, "api", reference));
    }),
  );
  expect(calls).toBe(120);
  expect(results.filter((result) => result.requests.attempted === 0)).toHaveLength(1);

  const versions = inventory(3, {
    "node_modules/react": packageEntry("19.0.0"),
    "node_modules/other/node_modules/react": packageEntry("18.0.0"),
  });
  const current = versions.resolve("react", "19.0.0");
  const prior = versions.resolve("react", "18.0.0");
  if (!current || !prior) throw new Error("fixture packages must be issued");
  const retained = new Context7DocumentationProvider({
    enabled: true,
    apiKey: "k",
    fetch: async (u) =>
      new URL(u).pathname.endsWith("/libs/search")
        ? response({ results: [{ ...lib.results[0], versions: ["19.0.0", "18.0.0"] }] })
        : response(context([code("id", { code: "x" })])),
  });
  const first = await retained.lookup(request("first", "one", current));
  const second = await retained.lookup(request("second", "two", prior));
  const again = await retained.lookup(request("again", "one", current));
  expect([first.requests.attempted, second.requests.attempted, again.requests.attempted]).toEqual([2, 2, 0]);
  expect(again.requests.deduped).toBe(1);
  if (first.status === "ok" && again.status === "ok") {
    expect(first.links.every((link) => link.claim_id === "first")).toBe(true);
    expect(again.links.every((link) => link.claim_id === "again")).toBe(true);
  }
});

test("accounts attempts per retrieval for success, failure, rejection, and dedupe", async () => {
  let calls = 0;
  const p = new Context7DocumentationProvider({
    enabled: true,
    apiKey: "k",
    fetch: async (u) => {
      calls++;
      return new URL(u).searchParams.get("libraryName") === "react" && calls === 1
        ? response({}, 500)
        : complete(new URL(u));
    },
  });
  const failed = await p.lookup(request("failed", "failure"));
  expect(failed.requests).toEqual({ attempted: 1, deduped: 0 });
  const disabled = await new Context7DocumentationProvider({ enabled: false }).lookup(request());
  expect(disabled.requests).toEqual({ attempted: 0, deduped: 0 });
  const successful = new Context7DocumentationProvider({
    enabled: true,
    apiKey: "k",
    fetch: async (u) => complete(new URL(u)),
  });
  const a = successful.lookup(request("a", "dedupe"));
  const b = successful.lookup(request("b", "dedupe"));
  const [original, duplicate] = await Promise.all([a, b]);
  expect(original.requests.attempted).toBe(2);
  expect(duplicate.requests).toEqual({ attempted: 0, deduped: 1 });
});

test("run abort settles queued and noncooperative fetches without later dispatch", async () => {
  const controller = new AbortController();
  let calls = 0;
  let rejectLate = (_error: Error): void => {};
  const late = new Promise<Response>((_resolve, reject) => {
    rejectLate = reject;
  });
  const p = new Context7DocumentationProvider({
    enabled: true,
    apiKey: "k",
    signal: controller.signal,
    fetch: async () => {
      calls++;
      return await late;
    },
  });
  const packages = inventory(
    3,
    {
      "node_modules/react": packageEntry(),
      "node_modules/vue": packageEntry("3.0.0", "vue"),
      "node_modules/svelte": packageEntry("5.0.0", "svelte"),
    },
    new Set(["react", "vue", "svelte"]),
  );
  const react = packages.resolve("react");
  const vue = packages.resolve("vue");
  const svelte = packages.resolve("svelte");
  if (!react || !vue || !svelte) throw Error("fixture packages must be issued");
  const pending = Promise.all([
    p.lookup(request("a", "one", react)),
    p.lookup(request("b", "two", vue)),
    p.lookup(request("c", "three", svelte)),
  ]);
  while (calls < 2) await Promise.resolve();
  controller.abort();
  const results = await pending;
  expect(calls).toBe(2);
  expect(results.map((result) => result.requests.attempted)).toEqual([1, 1, 0]);
  expect(results.every((result) => result.status === "timeout")).toBe(true);
  rejectLate(new Error("late"));
});

test("run abort interrupts an active noncooperative response body", async () => {
  const controller = new AbortController();
  const stalled = new ReadableStream({ pull() {} });
  let calls = 0;
  const p = new Context7DocumentationProvider({
    enabled: true,
    apiKey: "k",
    signal: controller.signal,
    fetch: async (u) => {
      calls++;
      return new URL(u).pathname.endsWith("/libs/search") ? response(lib) : new Response(stalled);
    },
  });
  const pending = p.lookup(request());
  while (calls < 2) await Promise.resolve();
  controller.abort();
  const result = await pending;
  expect(result.status).toBe("timeout");
  expect(result.requests.attempted).toBe(2);
});

test("aborts after acquisition before dispatch without retaining a slot", async () => {
  const controller = new AbortController();
  let calls = 0;
  const p = new Context7DocumentationProvider({
    enabled: true,
    apiKey: "k",
    signal: controller.signal,
    fetch: async () => {
      calls++;
      return response(lib);
    },
  });
  const pending = p.lookup(request());
  controller.abort();
  const result = await pending;
  expect(result.status).toBe("timeout");
  expect(result.requests).toEqual({ attempted: 0, deduped: 0 });
  expect(calls).toBe(0);
});

test("cancels a late successful fetch body after abort", async () => {
  const controller = new AbortController();
  let calls = 0;
  let cancelCount = 0;
  let resolve = (_response: Response): void => {};
  const late = new Promise<Response>((done) => {
    resolve = done;
  });
  const p = new Context7DocumentationProvider({
    enabled: true,
    apiKey: "k",
    signal: controller.signal,
    fetch: async () => {
      calls++;
      return await late;
    },
  });
  const pending = p.lookup(request());
  while (calls === 0) await Promise.resolve();
  controller.abort();
  expect((await pending).status).toBe("timeout");
  resolve(new Response(new ReadableStream({ cancel: () => void cancelCount++ })));
  await new Promise((done) => setTimeout(done));
  expect(cancelCount).toBe(1);
});

test("observes late rejection when fetch aborts before race registration", async () => {
  const controller = new AbortController();
  let reject = (_error: Error): void => {};
  const late = new Promise<Response>((_resolve, fail) => {
    reject = fail;
  });
  const p = new Context7DocumentationProvider({
    enabled: true,
    apiKey: "k",
    signal: controller.signal,
    fetch: async () => {
      controller.abort();
      return await late;
    },
  });
  expect((await p.lookup(request())).status).toBe("timeout");
  reject(new Error("late"));
  await Promise.resolve();
});
