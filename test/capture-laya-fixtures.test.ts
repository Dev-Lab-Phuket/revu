import { expect, test } from "bun:test";
import { captureFixtures, fetchLayaJson } from "../scripts/capture-laya-fixtures.ts";

test("manual capture obtains health model then writes validated route fixtures without live network", async () => {
  const requests: Array<{ path: string; init: RequestInit | undefined }> = [];
  const routeIds: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetch = (async (url: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    requests.push({ path, init });
    if (path === "/health") return Response.json({ model: "health-model", laya_version: "v1" });
    const id =
      Object.keys((JSON.parse(String(init?.body)) as { questions: Record<string, unknown> }).questions)[0] ??
      "gate";
    routeIds.push(id);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await Promise.resolve();
    inFlight--;
    const answer =
      id === "second_sample"
        ? { type: "noul", noul: 0.8 }
        : id === "gate"
          ? {
              type: "choice",
              choice: "full",
              probabilities: { full: 0.7, light: 0.2, skip: 0.1 },
            }
          : {
              type: "choice",
              choice: "accepted",
              probabilities: {
                accepted: 0.4,
                fixed: 0.1,
                instruction: 0.1,
                open: 0.1,
                question: 0.1,
                rejected: 0.2,
              },
            };
    return Response.json({ answers: { [id]: answer }, latency_ms: 1 });
  }) as typeof globalThis.fetch;
  const fixtures = await captureFixtures("http://127.0.0.1:7791", {
    fetch,
    now: () => new Date("2026-09-25T12:00:00.000Z"),
  });
  expect(requests.map(({ path, init }) => [path, init?.method])).toEqual([
    ["/health", "GET"],
    ["/route", "POST"],
    ["/route", "POST"],
    ["/route", "POST"],
  ]);
  expect(maxInFlight).toBe(1);
  expect(routeIds).toEqual(["gate", "second_sample", "reply"]);
  expect(requests.every(({ init }) => init?.redirect === "error")).toBe(true);
  expect(fixtures).toHaveLength(3);
  for (const { fixture } of fixtures)
    expect(fixture).toMatchObject({
      model: "health-model",
      laya_version: "v1",
      captured_at: "2026-09-25T12:00:00.000Z",
      answers: expect.any(Object),
    });
});

test("manual capture requires health model and valid route answers", async () => {
  await expect(fetchLayaJson("http://localhost:7791", "/health", {})).rejects.toThrow("literal loopback");
  const missingModel = (async () => Response.json({})) as unknown as typeof fetch;
  await expect(captureFixtures("http://127.0.0.1:7791", { fetch: missingModel })).rejects.toThrow("no model");
  const malformed = (async (url: Parameters<typeof fetch>[0]) =>
    new URL(String(url)).pathname === "/health"
      ? Response.json({ model: "health-model" })
      : Response.json({ answers: { gate: { type: "score", score: 1 } } })) as typeof fetch;
  await expect(captureFixtures("http://127.0.0.1:7791", { fetch: malformed })).rejects.toThrow("malformed");
});
