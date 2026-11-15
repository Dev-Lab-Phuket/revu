import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { LayaHttpDecisionClient, isLoopbackDecisionUrl } from "../src/runner/decision.ts";
import { fromLayaAnswer, normalizeLayaAnswers, toLayaQuestion } from "../src/runner/laya-protocol.ts";
import { DECISION_QUESTIONS } from "../src/stages/decision-coordinator.ts";

const question = { second_sample: { type: "noul" as const, instructions: "Second sample?" } };
const answer = { answers: { second_sample: { type: "noul", noul: 0.8 } } };
const fixture = async (name: string) =>
  JSON.parse(await readFile(join(import.meta.dir, "fixtures", "laya", name), "utf8")) as {
    answers: Record<string, unknown>;
    model: string;
    request: { questions: Record<string, unknown>; state: Record<string, unknown> };
  };

async function server(handler: (request: Request) => Response | Promise<Response>) {
  const instance = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  return { url: `http://127.0.0.1:${instance.port}`, stop: () => instance.stop(true) };
}

test("live Laya fixtures replay through health and route while ignoring answer metadata", async () => {
  for (const [name, id] of [
    ["gate-choice.json", "gate"],
    ["noul.json", "second_sample"],
    ["reply-choice.json", "reply"],
  ] as const) {
    const captured = await fixture(name);
    let routeBody: { questions: Record<string, unknown> } | undefined;
    const mock = await server(async (request) => {
      if (new URL(request.url).pathname === "/health") return Response.json({ model: captured.model });
      routeBody = (await request.json()) as { questions: Record<string, unknown> };
      return Response.json({ answers: captured.answers, latency_ms: 1 });
    });
    try {
      const questions = { [id]: DECISION_QUESTIONS[id] };
      expect(captured.request.questions).toEqual({ [id]: toLayaQuestion(DECISION_QUESTIONS[id]) });
      const expected = normalizeLayaAnswers({ answers: captured.answers }, questions);
      expect(expected).not.toBeNull();
      const result = await new LayaHttpDecisionClient({ url: mock.url }).decide(
        captured.request.state,
        questions,
      );
      expect(result).toMatchObject({ answers: expected, model: captured.model });
      expect(routeBody?.questions).toEqual({ [id]: toLayaQuestion(DECISION_QUESTIONS[id]) });
    } finally {
      mock.stop();
    }
  }
});

test("shared Laya protocol strictly normalizes answers while allowing metadata and ties", () => {
  const choice = DECISION_QUESTIONS.gate;
  const noul = DECISION_QUESTIONS.second_sample;
  expect(fromLayaAnswer(noul, { type: "noul", noul: 0.8, confidence: 1 })).toEqual({ p_true: 0.8 });
  for (const raw of [
    {},
    { noul: -0.1 },
    { noul: 1.1 },
    { noul: Number.NaN },
    { noul: Number.POSITIVE_INFINITY },
  ])
    expect(fromLayaAnswer(noul, raw)).toBeNull();
  for (const raw of [
    { probabilities: { full: 0.5, light: 0.5 } },
    { probabilities: { full: 0.5, light: 0.5, skip: 0, extra: 0 } },
    { probabilities: { full: -0.1, light: 0.6, skip: 0.5 } },
    { probabilities: { full: Number.NaN, light: 0, skip: 0 } },
    { probabilities: { full: Number.POSITIVE_INFINITY, light: 0, skip: 0 } },
    { probabilities: { full: 0.5, light: 0.2, skip: 0.2 } },
    { choice: "skip", probabilities: { full: 0.7, light: 0.2, skip: 0.1 } },
  ])
    expect(fromLayaAnswer(choice, raw)).toBeNull();
  expect(
    fromLayaAnswer(choice, {
      choice: "light",
      probabilities: { full: 0.5, light: 0.5, skip: 0 },
      confidence: 1,
    }),
  ).toEqual({ probs: { full: 0.5, light: 0.5, skip: 0 } });
  expect(fromLayaAnswer({ type: "score", instructions: "Score." }, { score: 1 })).toBeNull();
  const questions = { gate: choice, second_sample: noul };
  const valid = {
    answers: {
      gate: { choice: "full", probabilities: { full: 0.7, light: 0.2, skip: 0.1 }, confidence: 1 },
      second_sample: { noul: 0.8, action: "sample" },
    },
    latency_ms: 1,
  };
  expect(normalizeLayaAnswers(valid, questions)).toEqual({
    gate: { probs: { full: 0.7, light: 0.2, skip: 0.1 } },
    second_sample: { p_true: 0.8 },
  });
  for (const answers of [
    { gate: valid.answers.gate },
    { ...valid.answers, extra: {} },
    { wrong: valid.answers.gate, second_sample: valid.answers.second_sample },
  ])
    expect(normalizeLayaAnswers({ answers }, questions)).toBeNull();
});

test("decision client gets health model once then posts route payload", async () => {
  const requests: Array<{ body?: unknown; method: string; path: string }> = [];
  const mock = await server(async (request) => {
    const path = new URL(request.url).pathname;
    requests.push({
      path,
      method: request.method,
      ...(path === "/route" ? { body: await request.json() } : {}),
    });
    return path === "/health"
      ? Response.json({ model: "health-model", version: "v1" })
      : Response.json({ ...answer, model: "ignored", latency_ms: 1 });
  });
  try {
    const client = new LayaHttpDecisionClient({ url: mock.url });
    expect(await client.decide({ path: "a" }, question)).toEqual({
      answers: { second_sample: { p_true: 0.8 } },
      latency_ms: expect.any(Number),
      model: "health-model",
    });
    await client.decide({ path: "b" }, question);
    expect(client.model).toBe("health-model");
    expect(requests.map(({ path, method }) => [path, method])).toEqual([
      ["/health", "GET"],
      ["/route", "POST"],
      ["/route", "POST"],
    ]);
    expect(requests[1]?.body).toEqual({
      state: { path: "a" },
      questions: { second_sample: { type: "noul", instructions: "Second sample?" } },
    });
  } finally {
    mock.stop();
  }
});

test("decision client fails open and trips breaker for unavailable or malformed health", async () => {
  for (const health of [
    Response.json({}),
    Response.json({ model: " " }),
    new Response(null, { status: 503 }),
  ]) {
    let calls = 0;
    const client = new LayaHttpDecisionClient({
      url: "http://127.0.0.1:7791",
      fetch: (async () => {
        calls++;
        return health.clone();
      }) as unknown as typeof fetch,
    });
    expect(await client.decide({}, question)).toBeNull();
    expect(await client.decide({}, question)).toBeNull();
    expect(calls).toBe(1);
  }
});

test("decision client treats health ok false as unavailable", async () => {
  let calls = 0;
  const client = new LayaHttpDecisionClient({
    url: "http://127.0.0.1:7791",
    fetch: (async () => {
      calls++;
      return Response.json({ ok: false, model: "health-model" });
    }) as unknown as typeof fetch,
  });
  expect(await client.decide({}, question)).toBeNull();
  expect(calls).toBe(1);
});

test("decision client rejects malformed route answers and ignores route model and latency", async () => {
  const mock = await server((request) =>
    new URL(request.url).pathname === "/health"
      ? Response.json({ model: "health-model" })
      : Response.json({
          answers: { second_sample: { type: "noul", noul: 2 } },
          model: "route-model",
          latency_ms: 1,
        }),
  );
  try {
    const client = new LayaHttpDecisionClient({ url: mock.url });
    expect(await client.decide({}, question)).toBeNull();
    expect(client.model).toBe("health-model");
  } finally {
    mock.stop();
  }
});

test("concurrent first calls share health while routes remain independent", async () => {
  let healthCalls = 0;
  let routeCalls = 0;
  const client = new LayaHttpDecisionClient({
    url: "http://127.0.0.1:7791",
    fetch: (async (url) => {
      if (new URL(String(url)).pathname === "/health") {
        healthCalls++;
        await Promise.resolve();
        return Response.json({ model: "health-model" });
      }
      routeCalls++;
      return Response.json(answer);
    }) as typeof fetch,
  });
  const results = await Promise.all(
    Array.from({ length: 4 }, (_, index) => client.decide({ index }, question)),
  );
  expect(results.every(Boolean)).toBe(true);
  expect(healthCalls).toBe(1);
  expect(routeCalls).toBe(4);
});

test("breaker drains queued waiters after a route failure", async () => {
  let healthCalls = 0;
  const routes: Array<{ reject: (error: Error) => void; resolve: (response: Response) => void }> = [];
  const client = new LayaHttpDecisionClient({
    url: "http://127.0.0.1:7791",
    fetch: (async (url) => {
      if (new URL(String(url)).pathname === "/health") {
        healthCalls++;
        return Response.json({ model: "health-model" });
      }
      return new Promise<Response>((resolve, reject) => routes.push({ resolve, reject }));
    }) as typeof fetch,
  });
  const calls = Array.from({ length: 5 }, () => client.decide({}, question));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(healthCalls).toBe(1);
  expect(routes).toHaveLength(4);
  routes[0]?.reject(new Error("offline"));
  expect(await calls[4]).toBeNull();
  expect(routes).toHaveLength(4);
  for (const route of routes.slice(1)) route.resolve(Response.json(answer));
  const results = await Promise.all(calls);
  expect(results[0]).toBeNull();
  expect(results.slice(1, 4).every(Boolean)).toBe(true);
});

test("decision client preserves timeout and loopback-only fail-open behavior", async () => {
  expect(isLoopbackDecisionUrl("http://localhost:7791")).toBe(false);
  expect(isLoopbackDecisionUrl("http://127.42.0.1:7791")).toBe(true);
  const pending = ((_: Parameters<typeof fetch>[0], init?: RequestInit) =>
    new Promise<Response>((_, reject) =>
      init?.signal?.addEventListener("abort", () => reject(new Error("timed out"))),
    )) as typeof fetch;
  const client = new LayaHttpDecisionClient({
    url: "http://127.0.0.1:7791",
    fetch: pending,
    timeoutMs: 1,
  });
  expect(await client.decide({}, question)).toBeNull();
  expect(await client.decide({}, question)).toBeNull();
  expect(await new LayaHttpDecisionClient({ url: "http://localhost:7791" }).decide({}, question)).toBeNull();
});
