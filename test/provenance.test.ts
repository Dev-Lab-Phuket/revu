import { expect, test } from "bun:test";
import {
  MAX_PROVENANCE_METADATA_LENGTH,
  MAX_PROVENANCE_SESSION_LENGTH,
  validateReviewerTaskProvenance,
} from "../src/provenance.ts";

function provenance(...args: [] | [unknown]) {
  const [session_id] = args;
  return {
    attempts: [
      {
        ordinal: 1,
        purpose: "initial",
        outcome: "success",
        usage_complete: true,
        ...(args.length ? { session_id } : {}),
      },
    ],
  };
}

test("provenance accepts optional nullable session ids and rejects invalid supplied values", () => {
  expect(() => validateReviewerTaskProvenance(provenance() as never)).not.toThrow();
  for (const session_id of [undefined, null, "session"])
    expect(() => validateReviewerTaskProvenance(provenance(session_id) as never)).not.toThrow();
  for (const session_id of [1, "", "x".repeat(MAX_PROVENANCE_SESSION_LENGTH + 1)])
    expect(() => validateReviewerTaskProvenance(provenance(session_id) as never)).toThrow(
      "invalid provenance attempt",
    );
});

// biome-ignore format: provenance metadata vectors are intentionally compact.
test("provenance validates attempt transport metadata", () => {
  const valid = { ...provenance(), attempts: [{ ...provenance().attempts[0], backend: "direct", endpoint: "x".repeat(MAX_PROVENANCE_METADATA_LENGTH), provider: "openai", cost_reported: 0, variant_ignored: true }] };
  expect(() => validateReviewerTaskProvenance(valid as never)).not.toThrow();
  for (const attempt of [
    { ...valid.attempts[0], backend: "x".repeat(MAX_PROVENANCE_METADATA_LENGTH + 1) },
    { ...valid.attempts[0], endpoint: "bad\nvalue" },
    { ...valid.attempts[0], provider: "" },
    { ...valid.attempts[0], cost_reported: -1 },
    { ...valid.attempts[0], cost_reported: Number.NaN },
    { ...valid.attempts[0], variant_ignored: "true" },
    { ...valid.attempts[0], extra: true },
  ]) expect(() => validateReviewerTaskProvenance({ attempts: [attempt] } as never)).toThrow("invalid provenance attempt");
});

test("billing and explicit fallback provenance remain strict and secret-free", () => {
  const attempt = { ...provenance().attempts[0], billing: "api", fallback_from: "subscription-owner" };
  expect(() => validateReviewerTaskProvenance({ attempts: [attempt] } as never)).not.toThrow();
  for (const fields of [
    { billing: "mixed" },
    { fallback_from: "" },
    { fallback_from: "/private/auth.json" },
    { accessToken: "secret" },
    { accountId: "account" },
    { native_history: [] },
  ])
    expect(() => validateReviewerTaskProvenance({ attempts: [{ ...attempt, ...fields }] } as never)).toThrow(
      "invalid provenance attempt",
    );
});
