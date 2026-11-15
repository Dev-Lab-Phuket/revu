import { expect, spyOn, test } from "bun:test";
import { HindsightClient } from "../src/memory/hindsight.ts";
import { recallQueryCap } from "../src/memory/provider.ts";
import type { Finding } from "../src/types.ts";

test("review bank id validates GitHub key and uses owner__repo", () => {
  expect(HindsightClient.reviewBankId("owner/name")).toBe("review::owner__name");
  expect(() => HindsightClient.reviewBankId("owner/name/extra")).toThrow("invalid GitHub repo key");
});

test("check and profile use live contract paths", async () => {
  const calls: string[] = [];
  const client = new HindsightClient({
    reviewBankId: "review::owner__name",
    fetch: async (url, init) => {
      calls.push(`${init?.method} ${new URL(String(url)).pathname}`);
      if (calls.at(-1) === "GET /health") return Response.json({ ok: true });
      if (calls.at(-1) === "GET /v1/default/banks/review%3A%3Aowner__name/profile")
        return Response.json({ id: "review::owner__name" });
      return new Response("wrong route body must not leak", { status: 500 });
    },
  });
  expect(await client.check()).toEqual({ ok: true, detail: "ok" });
  expect((await client.profile()).status).toBe("ok");
  expect(calls).toEqual(["GET /health", "GET /v1/default/banks/review%3A%3Aowner__name/profile"]);
});

test("recall encodes full bank id and treats missing review bank as empty", async () => {
  const calls: string[] = [];
  const client = new HindsightClient({
    reviewBankId: "review::owner__name",
    fetch: async (url, init) => {
      calls.push(`${init?.method} ${url}`);
      return new Response("{}", { status: 404 });
    },
  });
  const out = await client.recall(["q"]);
  expect(calls[0]).toContain("/v1/default/banks/review%3A%3Aowner__name/memories/recall");
  expect(out.hits).toEqual([]);
  expect(out.notes).toContain("review bank not created");
});

test("recall deduplicates failure notes across queries", async () => {
  const client = new HindsightClient({
    reviewBankId: "review::owner__name",
    fetch: async () => new Response("{}", { status: 404 }),
  });
  const out = await client.recall(["q1", "q2", "q3"]);
  expect(out.notes.filter((note) => note === "review bank not created")).toHaveLength(1);
});

for (const devBankId of [undefined, "opencode::owner/name"]) {
  test(`recall gives all healthy slow queries a chance (${devBankId ? "two banks" : "review only"})`, async () => {
    let now = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const sent: string[] = [];
    try {
      const client = new HindsightClient({
        reviewBankId: "review::owner__name",
        ...(devBankId ? { devBankId } : {}),
        fetch: async (_url, init) => {
          sent.push(JSON.parse(String(init?.body)).query);
          // Three seconds of semantic retrieval per query: 24s/48s overall.
          now += 3_000;
          return Response.json({ results: [{ id: String(sent.length), text: "hit", score: 1 }] });
        },
      });
      const queries = Array.from({ length: recallQueryCap }, (_, i) => `q${i}`);
      const out = await client.recall(queries);
      expect(sent).toEqual(devBankId ? [...queries, ...queries] : queries);
      expect(out.status).toBe("ok");
      expect(out.notes).toEqual([]);
      expect(out.hits).toHaveLength(devBankId ? 16 : 8);
    } finally {
      clock.mockRestore();
    }
  });
}

for (const stall of ["fetch", "body"]) {
  test(`recall total budget caps the final in-flight ${stall} and preserves partial hits`, async () => {
    let requests = 0;
    let aborted = false;
    const client = new HindsightClient({
      reviewBankId: "review::owner__name",
      devBankId: "opencode::owner/name",
      recallTimeoutMs: 1_000,
      recallBudgetMs: 40,
      fetch: async (_url, init) => {
        requests += 1;
        if (requests === 1) return Response.json({ results: [{ id: "prior", text: "retained", score: 1 }] });
        const signal = init?.signal;
        if (stall === "fetch") {
          return await new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("aborted", "AbortError"));
            });
          });
        }
        return new Response(
          new ReadableStream({
            start(controller) {
              signal?.addEventListener("abort", () => {
                aborted = true;
                controller.error(new DOMException("aborted", "AbortError"));
              });
            },
          }),
        );
      },
    });
    const started = Date.now();
    // The final review query stalls; the dev bank must never start.
    const out = await client.recall(["q1", "q2"]);
    expect(Date.now() - started).toBeLessThan(500);
    expect(aborted).toBe(true);
    expect(requests).toBe(2);
    expect(out.status).toBe("partial");
    expect(out.hits.map((hit) => hit.id)).toEqual(["prior"]);
    expect(out.notes).toContain("review recall unavailable: timeout");
    expect(out.notes).toContain("recall budget exhausted");
    await Bun.sleep(10);
    expect(requests).toBe(2);
  });
}

test("recall request timeout is distinct from its total budget and generic reads", async () => {
  let requests = 0;
  const client = new HindsightClient({
    reviewBankId: "review::owner__name",
    timeoutMs: 1,
    recallTimeoutMs: 20,
    recallBudgetMs: 1_000,
    fetch: async (_url, init) => {
      requests += 1;
      if (requests === 1)
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("x", "AbortError")));
        });
      await Bun.sleep(5);
      return Response.json({ results: [{ id: "later", text: "hit", score: 1 }] });
    },
  });
  const started = Date.now();
  const out = await client.recall(["q1", "q2"]);
  expect(Date.now() - started).toBeLessThan(500);
  expect(requests).toBe(2);
  expect(out.status).toBe("partial");
  expect(out.hits.map((hit) => hit.id)).toEqual(["later"]);
  expect(out.notes).toEqual(["review recall unavailable: timeout"]);
});

test("dev bank recall is read-only and mutations stay on review bank", async () => {
  const calls: { method: string | undefined; url: string }[] = [];
  const client = new HindsightClient({
    reviewBankId: "review::owner__name",
    devBankId: "opencode::owner/name",
    fetch: async (url, init) => {
      calls.push({ method: init?.method, url: String(url) });
      return Response.json({ results: [] });
    },
  });
  await client.recall(["q"]);
  expect(calls.map((c) => c.method)).toEqual(["POST", "POST"]);
  expect(calls[1]?.url).toContain("opencode%3A%3Aowner%2Fname/memories/recall");
  calls.length = 0;
  await client.retainOutcome(finding(), "accepted");
  expect(calls.map((c) => c.method)).toEqual(["PUT", "POST"]);
  expect(calls.every((c) => !c.url.includes("opencode"))).toBe(true);
});

test("retain creates bank before memory and keeps accepted/fixed outcomes", async () => {
  const bodies: unknown[] = [];
  const methods: string[] = [];
  const urls: string[] = [];
  const client = new HindsightClient({
    reviewBankId: "review::owner__name",
    fetch: async (_url, init) => {
      urls.push(String(_url));
      methods.push(init?.method ?? "GET");
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true });
    },
  });
  expect((await client.retainOutcome(finding({ fingerprint: "fp" }), "accepted")).retained).toBe(true);
  expect((await client.retainOutcome(finding({ fingerprint: "fp" }), "fixed")).retained).toBe(true);
  expect((await client.retainOutcome(finding({ fingerprint: "fp" }), "accepted")).retained).toBe(true);
  expect((await client.retainOutcome(finding({ fingerprint: "other" }), "accepted")).retained).toBe(true);
  expect(methods).toEqual(["PUT", "POST", "PUT", "POST", "PUT", "POST", "PUT", "POST"]);
  expect(urls.map((url) => new URL(url).pathname)).toEqual([
    "/v1/default/banks/review%3A%3Aowner__name",
    "/v1/default/banks/review%3A%3Aowner__name/memories",
    "/v1/default/banks/review%3A%3Aowner__name",
    "/v1/default/banks/review%3A%3Aowner__name/memories",
    "/v1/default/banks/review%3A%3Aowner__name",
    "/v1/default/banks/review%3A%3Aowner__name/memories",
    "/v1/default/banks/review%3A%3Aowner__name",
    "/v1/default/banks/review%3A%3Aowner__name/memories",
  ]);
  expect((bodies[0] as { name: string; disposition: object }).name).toBe("review::owner__name");
  expect((bodies[0] as { disposition: object }).disposition).toEqual({
    skepticism: 1,
    literalism: 1,
    empathy: 1,
  });
  expect((bodies[1] as { items: { tags: string[] }[] }).items[0]?.tags).toContain("outcome:accepted");
  expect((bodies[3] as { items: { tags: string[] }[] }).items[0]?.tags).toContain("outcome:fixed");
  const acceptedId = (bodies[1] as { operation_id: string }).operation_id;
  const fixedId = (bodies[3] as { operation_id: string }).operation_id;
  const otherAcceptedId = (bodies[7] as { operation_id: string }).operation_id;
  expect(acceptedId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(fixedId).not.toBe(acceptedId);
  expect((bodies[5] as { operation_id: string }).operation_id).toBe(acceptedId);
  expect(otherAcceptedId).not.toBe(acceptedId);
});

test("non-TUI retention IDs are scoped to the review bank", async () => {
  const operationIds: string[] = [];
  const fetch = async (_url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { operation_id?: string };
    if (body.operation_id) operationIds.push(body.operation_id);
    return Response.json({ ok: true });
  };
  const findingWithFingerprint = finding({ fingerprint: "fp" });
  await new HindsightClient({ reviewBankId: "review::owner__name", fetch }).retainOutcome(
    findingWithFingerprint,
    "accepted",
  );
  await new HindsightClient({ reviewBankId: "review::other__name", fetch }).retainOutcome(
    findingWithFingerprint,
    "accepted",
  );
  expect(operationIds).toHaveLength(2);
  expect(operationIds[0]).not.toBe(operationIds[1]);
});

test("recall skips malformed items, dedups, sorts, caps, and redacts auth errors", async () => {
  const items = Array.from({ length: 25 }, (_, i) => ({ id: `id${i}`, text: `t${i}`, score: i }));
  items.push({ id: "id1", text: "better", score: 99 });
  const client = new HindsightClient({
    reviewBankId: "review::owner__name",
    bearerToken: "secret",
    fetch: async () => Response.json({ results: [null, { id: "bad" }, ...items] }),
  });
  const out = await client.recall(["q"]);
  expect(out.hits).toHaveLength(20);
  expect(out.hits[0]?.text).toBe("better");
  expect(out.notes).toContain("skipped malformed recall item");
  const bad = new HindsightClient({
    reviewBankId: "review::owner__name",
    fetch: async () => {
      throw new Error("Bearer secret failed");
    },
  });
  expect((await bad.recall(["q"])).notes.join(" ")).not.toContain("secret");
});

test("hindsight recall uses shared query cap without extra queries", async () => {
  const sent: string[] = [];
  const client = new HindsightClient({
    reviewBankId: "review::owner__name",
    fetch: async (_url, init) => {
      sent.push((JSON.parse(String(init?.body)) as { query: string }).query);
      return Response.json({ results: [] });
    },
  });
  await client.recall(Array.from({ length: recallQueryCap + 2 }, (_, i) => `q${i}`));
  expect(sent).toEqual(Array.from({ length: recallQueryCap }, (_, i) => `q${i}`));
});

test("timeout, byte cap, non-json, and http errors are typed statuses", async () => {
  const timeout = new HindsightClient({
    reviewBankId: "review::owner__name",
    timeoutMs: 1,
    fetch: (_u, init) =>
      new Promise((_r, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new DOMException("x", "AbortError"))),
      ),
  });
  expect((await timeout.recall(["q"])).notes.join(" ")).toContain("timeout");
  const huge = new HindsightClient({
    reviewBankId: "review::owner__name",
    fetch: async () => new Response("x".repeat(512_001)),
  });
  expect((await huge.recall(["q"])).notes.join(" ")).toContain("response too large");
  const html = new HindsightClient({
    reviewBankId: "review::owner__name",
    fetch: async () => new Response("<html>"),
  });
  expect((await html.recall(["q"])).notes.join(" ")).toContain("invalid JSON response");
  const bad = new HindsightClient({
    reviewBankId: "review::owner__name",
    fetch: async () => new Response("{}", { status: 422 }),
  });
  expect((await bad.recall(["q"])).notes.join(" ")).toContain("HTTP 422");
});

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "f",
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "a.ts",
    line: 1,
    title: "T",
    body: "B",
    confidence: 1,
    verdict: "real",
    ...overrides,
  };
}
