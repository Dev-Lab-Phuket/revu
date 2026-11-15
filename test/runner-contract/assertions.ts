import { expect } from "bun:test";
import type { RunResult } from "../../src/runner/runner.ts";

export function expectApplicationPrompt(result: RunResult, prompt: string) {
  expect(result.text).toBe(prompt);
  expect(result.application_prompt?.bytes).toBe(Buffer.byteLength(prompt));
}

export function expectRunFailureShape(error: unknown) {
  const partial = (error as { partial: RunResult }).partial;
  expect(typeof partial.usage).toBe("object");
  expect(partial.usage).not.toBeNull();
  for (const field of ["input", "cache_read", "cache_write", "output", "reasoning", "turns"] as const)
    expect(typeof partial.usage[field]).toBe("number");
  expect(typeof partial.steps).toBe("number");
}
