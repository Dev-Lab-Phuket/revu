import { expect, test } from "bun:test";
import { extractFencedJson, extractJson } from "../src/stages/json-fence.ts";

test("first-fence mode preserves inventory leniency without changing strict modes", () => {
  const payload = JSON.stringify([{ body: "```json []```" }]);
  for (const suffix of ["after", "```json []```", "```json ["]) {
    const text = ["before", "```json", payload, "```", suffix].join("\n");
    expect(extractFencedJson(text, false, true)).toBe(payload);
    expect(() => extractJson(text)).toThrow("expected raw JSON array or exactly one json fence");
  }
});

test("line-anchored JSON fences preserve escaped code and CRLF", () => {
  const payload = JSON.stringify([{ body: "```json\n[]\n```", suggestion: "```ts\nx\n```" }]);
  expect(extractJson(["```json\t", payload, "```  "].join("\r\n"))).toBe(payload);
  expect(extractFencedJson(["prose", "```json", payload, "```", "prose"].join("\n"))).toBe(payload);
  expect(extractJson("```json []```")).toBe("[]");
});

test("legacy fence layouts preserve backticks and escaped JSON strings", () => {
  const payload = JSON.stringify([
    { body: 'Use ```ts code``` and ```json []``` with "quotes" and \\ paths' },
  ]);
  for (const text of [
    ["```json ", payload, "```"].join(""),
    ["```json\n", payload, "```"].join(""),
    ["```json", payload, "  ```"].join("\n"),
  ]) {
    expect(extractJson(text)).toBe(payload);
    expect(extractFencedJson(["before", text, "after"].join("\n"))).toBe(payload);
  }
});

test("mixed inline and multiline JSON fences are rejected in either order", () => {
  for (const text of [
    '```json [{"unexpected":true}]```\n```json\n[]\n```',
    "```json\n[]\n```\n```json []```",
  ]) {
    expect(() => extractJson(text)).toThrow("expected raw JSON array or exactly one json fence");
    expect(extractFencedJson(text)).toBeUndefined();
  }
});
test("strict and fallback modes reject duplicate or incomplete fences", () => {
  for (const text of [
    "```json\n[]\n```\n```json\n[]\n```",
    "```json []``` ```json []```",
    "```json\n[",
    "```ts\n[]\n```",
  ]) {
    expect(() => extractJson(text)).toThrow("expected raw JSON array or exactly one json fence");
    expect(extractFencedJson(text)).toBeUndefined();
  }
  expect(() => extractJson("```json\n[]\n```\nprose")).toThrow(
    "expected raw JSON array or exactly one json fence",
  );
});
