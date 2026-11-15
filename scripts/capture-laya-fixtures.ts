/**
 * Manual-only fixture capture. Tests import its helpers but never invoke this file as a program.
 * Run: LAYA_URL=http://127.0.0.1:7791 bun scripts/capture-laya-fixtures.ts
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { isLoopbackDecisionUrl } from "../src/runner/decision.ts";
import { fromLayaAnswer, toLayaQuestion } from "../src/runner/laya-protocol.ts";
import { DECISION_QUESTIONS } from "../src/stages/decision-coordinator.ts";

export const CAPTURE_TIMEOUT_MS = 1_500;

type CaptureId = "gate" | "second_sample" | "reply";
type Capture = { file: string; id: CaptureId; state: Record<string, unknown> };
type FetchOptions = { fetch?: typeof globalThis.fetch; timeoutMs?: number };

const captures: Capture[] = [
  { file: "gate-choice.json", id: "gate", state: { changed_lines: ["return saveCheckout(order);"], file: "src/payments/checkout.ts", hunk_headers: ["@@ -42,6 +42,7 @@ export async function checkout(order)"] } },
  { file: "noul.json", id: "second_sample", state: { file: "src/payments/checkout.ts", finding: "Order save errors are not surfaced to the caller.", kind: "bug", severity: "medium" } },
  { file: "reply-choice.json", id: "reply", state: { file: "src/payments/checkout.ts", reply: "Good catch — fixed in the latest commit.", thread: "Checkout error handling review thread" } },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function captureRequest(capture: Capture): { state: Record<string, unknown>; questions: Record<string, unknown> } {
  return { state: capture.state, questions: { [capture.id]: toLayaQuestion(DECISION_QUESTIONS[capture.id]) } };
}

export async function fetchLayaJson(url: string, path: "/health" | "/route", init: RequestInit, options: FetchOptions = {}): Promise<unknown> {
  if (!isLoopbackDecisionUrl(url)) throw new Error("LAYA_URL must be a literal loopback HTTP URL");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? CAPTURE_TIMEOUT_MS);
  try {
    const response = await (options.fetch ?? globalThis.fetch)(new URL(path, url), { ...init, redirect: "error", signal: controller.signal });
    if (!response.ok) throw new Error("Laya " + path + " returned " + response.status);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function layaHealth(url: string, options: FetchOptions): Promise<{ model: string; version?: string }> {
  const health = await fetchLayaJson(url, "/health", { method: "GET" }, options);
  if (!isRecord(health) || typeof health.model !== "string" || !health.model.trim())
    throw new Error("Laya health returned no model");
  const version = typeof health.laya_version === "string" ? health.laya_version : health.version;
  return {
    model: health.model.trim(),
    ...(typeof version === "string" ? { version } : {}),
  };
}

export async function captureFixtures(url: string, options: FetchOptions & { now?: () => Date } = {}): Promise<Array<{ file: string; fixture: Record<string, unknown> }>> {
  const { model, version } = await layaHealth(url, options);
  const now = options.now ?? (() => new Date());
  const fixtures: Array<{ file: string; fixture: Record<string, unknown> }> = [];
  for (const capture of captures) {
    const request = captureRequest(capture);
    const body = await fetchLayaJson(
      url,
      "/route",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) },
      options,
    );
    if (!isRecord(body) || !isRecord(body.answers))
      throw new Error("Laya returned an invalid " + capture.id + " response");
    const answer = body.answers[capture.id];
    if (!fromLayaAnswer(DECISION_QUESTIONS[capture.id], answer))
      throw new Error("Laya returned a malformed " + capture.id + " answer");
    fixtures.push({
      file: capture.file,
      fixture: {
        request,
        model,
        captured_at: now().toISOString(),
        ...(version ? { laya_version: version } : {}),
        answers: { [capture.id]: answer },
      },
    });
  }
  return fixtures;
}

if (import.meta.main) {
  const url = process.env.LAYA_URL;
  if (!url) throw new Error("Set LAYA_URL to a local sidecar URL");
  const directory = join(import.meta.dir, "..", "test", "fixtures", "laya");
  await mkdir(directory, { recursive: true });
  for (const { file, fixture } of await captureFixtures(url))
    await Bun.write(join(directory, file), JSON.stringify(fixture, null, 2) + "\n");
}
