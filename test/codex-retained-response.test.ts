import { expect, test } from "bun:test";
import { CodexTransportError, emptyCodexUsage } from "../src/runner/codex-raw-response.ts";
import { CodexRetainedResponse } from "../src/runner/codex-retained-response.ts";
import { MAX_RESPONSE_BYTES } from "../src/runner/transport.ts";

for (const [label, prefix, deltas] of [
  ["initial space prefix", " ", []],
  ["initial escaped whitespace prefix", "\n\t", []],
  ["first space delta", "", [" "]],
  ["first escaped whitespace delta", "", ["\n\t"]],
  ["split whitespace deltas", "", ["", " ", "\t", "\n"]],
  ["whitespace prefix and deltas", " ", ["", "\t", "\n"]],
] as const) {
  test(`empty arguments reservation survives ${label} at the exact boundary`, () => {
    const initial = {
      type: "toolCall",
      id: "call|item",
      name: "read_file",
      arguments: {},
      partialJson: prefix,
    };
    const final = { ...initial, partialJson: prefix + deltas.join("") };
    const bytes = Buffer.byteLength(JSON.stringify({ content: [final] }));
    if (final.partialJson === " ") expect(bytes).toBe(102);
    const usage = { ...emptyCodexUsage(), input: 42, output: 7, cache_read: 3 };
    for (const adjustment of [-1, 0, 1]) {
      const guard = new CodexRetainedResponse(bytes + adjustment);
      const block = { ...initial };
      const partial = { content: [block] };
      guard.validate({ type: "start", partial: { content: [] } }, usage);
      const start = () => guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
      const overflow = (validate: () => void) => {
        try {
          validate();
          throw new Error("expected whitespace overflow before toolcall_end");
        } catch (error) {
          expect(error).toBeInstanceOf(CodexTransportError);
          expect(error).toMatchObject({ code: "size", usage });
          if (error instanceof CodexTransportError) expect(error.usage).toBe(usage);
        }
      };
      if (adjustment < 0 && deltas.length === 0) overflow(start);
      else {
        start();
        for (let index = 0; index < deltas.length; index++) {
          const delta = deltas[index] ?? "";
          block.partialJson += delta;
          const stream = () =>
            guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
          if (adjustment < 0 && index === deltas.length - 1) overflow(stream);
          else stream();
        }
      }
    }
  });
}

for (const prefix of ["", " ", "\n\t"]) {
  test(`whitespace reservation is replaced once when arguments begin after ${JSON.stringify(prefix)}`, () => {
    const deltas = ["", " ", "\t", '{"path":"', 'README.md"}'];
    const initial = {
      type: "toolCall",
      id: "call|item",
      name: "read_file",
      arguments: {},
      partialJson: prefix,
    };
    const final = { ...initial, arguments: { path: "README.md" }, partialJson: prefix + deltas.join("") };
    const bytes = Buffer.byteLength(JSON.stringify({ content: [final] }));
    const usage = emptyCodexUsage();
    for (const adjustment of [-1, 0]) {
      const guard = new CodexRetainedResponse(bytes + adjustment);
      guard.validate({ type: "start", partial: { content: [] } }, usage);
      guard.validate({ type: "toolcall_start", contentIndex: 0, partial: { content: [initial] } }, usage);
      for (const delta of deltas.slice(0, -1))
        guard.validate({ type: "toolcall_delta", contentIndex: 0, delta }, usage);
      const finish = () =>
        guard.validate({ type: "toolcall_delta", contentIndex: 0, delta: deltas.at(-1) ?? "" }, usage);
      if (adjustment < 0) expect(finish).toThrow("Codex request size");
      else finish();
    }
  });
}

for (const [prefix, continuation] of [
  ['{"path":"', 'README.md"}'],
  ['{"path":"123', '456"}'],
  ['{"path":"\\', 'n"}'],
  ['{"path":"\\u00', '61"}'],
  ['{"n":1e', "+20}"],
  ['{"n":-', "1}"],
]) {
  test(`initial tool-call prefix seeds tokenizer: ${prefix}`, () => {
    const guard = new CodexRetainedResponse();
    const usage = emptyCodexUsage();
    const block = {
      type: "toolCall",
      id: "call|item",
      name: "read_file",
      arguments: {},
      partialJson: prefix,
    };
    const partial = { content: [block] };
    guard.validate({ type: "start", partial: { content: [] } }, usage);
    guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
    for (const delta of continuation ?? "")
      guard.validate({ type: "toolcall_delta", contentIndex: 0, delta }, usage);
  });
}

test("initial prefix scratch is counted once and decoded prefix is retained at the exact boundary", () => {
  const prefix = '{"path":"READ';
  const delta = 'ME.md"}';
  const initial = {
    type: "toolCall",
    id: "call|item",
    name: "read_file",
    arguments: {},
    partialJson: prefix,
  };
  const complete = { ...initial, arguments: { path: "README.md" }, partialJson: prefix + delta };
  const bytes = Buffer.byteLength(JSON.stringify({ content: [complete] }));
  const usage = { ...emptyCodexUsage(), input: 42 };
  for (const adjustment of [-1, 0]) {
    const guard = new CodexRetainedResponse(bytes + adjustment);
    guard.validate({ type: "start", partial: { content: [] } }, usage);
    guard.validate({ type: "toolcall_start", contentIndex: 0, partial: { content: [initial] } }, usage);
    const continuation = () => guard.validate({ type: "toolcall_delta", contentIndex: 0, delta }, usage);
    if (adjustment === 0) continuation();
    else {
      try {
        continuation();
        throw new Error("expected prefix boundary overflow");
      } catch (error) {
        expect(error).toMatchObject({ code: "size", usage });
      }
    }
  }
});

test("initial open string cannot hide numeric-looking retained overflow before toolcall_end", () => {
  const prefix = '{"path":"';
  const block = { type: "toolCall", id: "call|item", name: "read_file", arguments: {}, partialJson: prefix };
  const guard = new CodexRetainedResponse();
  const usage = { ...emptyCodexUsage(), input: 42, output: 7 };
  guard.validate({ type: "start", partial: { content: [] } }, usage);
  guard.validate({ type: "toolcall_start", contentIndex: 0, partial: { content: [block] } }, usage);
  // Scratch alone fits, but scratch plus decoded digits exceeds 8 MiB.
  const digits = "1".repeat(MAX_RESPONSE_BYTES / 2);
  expect(
    Buffer.byteLength(JSON.stringify({ content: [{ ...block, partialJson: prefix + digits }] })),
  ).toBeLessThan(MAX_RESPONSE_BYTES);
  try {
    for (let i = 0; i < digits.length; i += 60000)
      guard.validate({ type: "toolcall_delta", contentIndex: 0, delta: digits.slice(i, i + 60000) }, usage);
    throw new Error("expected digit-string overflow");
  } catch (error) {
    expect(error).toBeInstanceOf(CodexTransportError);
    expect(error).toMatchObject({ code: "size", usage });
  }
});

for (const spelling of ["\\q", "\\v", "\\0", "\\é"]) {
  test(`SDK-repaired invalid escape is rejected at toolcall_delta: ${spelling}`, () => {
    const json = `{"x":"${spelling}"}`;
    const block = {
      type: "toolCall",
      id: "call|item",
      name: "read_file",
      arguments: { x: spelling },
      partialJson: json,
    };
    const bytes = Buffer.byteLength(JSON.stringify({ content: [block] }));
    if (spelling === "\\q") expect(bytes).toBe(125);
    // The SDK doubles the invalid backslash before parsing and emitting.
    // Reject even below the size limit, and at every escape split.
    for (const deltas of [[json], [json.slice(0, 7), json.slice(7)], [...json]]) {
      for (const limit of [bytes - 1, bytes, bytes + 1]) {
        const guard = new CodexRetainedResponse(limit);
        const usage = { ...emptyCodexUsage(), input: 42, output: 7, cache_read: 3, reasoning: 2 };
        const current = { ...block, arguments: {} as Record<string, unknown>, partialJson: "" };
        const partial = { content: [current] };
        guard.validate({ type: "start", partial: { content: [] } }, usage);
        guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
        let rejected = false;
        for (const delta of deltas) {
          current.partialJson += delta;
          current.arguments = current.partialJson.includes(spelling) ? block.arguments : {};
          // Never serialize the growing SDK object to reject an escape.
          Object.defineProperty(current.arguments, "toJSON", {
            configurable: true,
            value() {
              throw new Error("growing arguments serialized");
            },
          });
          try {
            guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
          } catch (error) {
            expect(current.partialJson).toContain(spelling);
            expect(error).toMatchObject({ code: "protocol", message: "Codex request protocol", usage });
            rejected = true;
            break;
          }
        }
        expect(rejected).toBe(true);
      }
    }
  });
}

test("repeated SDK-repaired escapes cannot evade the default retained limit", () => {
  const block = {
    type: "toolCall",
    id: "call|item",
    name: "read_file",
    arguments: { x: "" },
    partialJson: '{"x":""}',
  };
  const base = Buffer.byteLength(JSON.stringify({ content: [block] }));
  // Each repaired escape retains three canonical bytes and three scratch bytes.
  const count = Math.floor((MAX_RESPONSE_BYTES - base) / 6) + 1;
  block.arguments.x = "\\q".repeat(count);
  block.partialJson = `{"x":"${block.arguments.x}"}`;
  const bytes = Buffer.byteLength(JSON.stringify({ content: [block] }));
  expect(bytes).toBeGreaterThan(MAX_RESPONSE_BYTES);
  expect(bytes - count).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
  const guard = new CodexRetainedResponse();
  const usage = { ...emptyCodexUsage(), input: 42, output: 7, cache_read: 3, reasoning: 2 };
  const partial = { content: [{ ...block, arguments: {}, partialJson: "" }] };
  guard.validate({ type: "start", partial: { content: [] } }, usage);
  guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
  partial.content[0] = block;
  try {
    guard.validate({ type: "toolcall_delta", contentIndex: 0, delta: block.partialJson, partial }, usage);
    throw new Error("expected repaired-escape delta rejection");
  } catch (error) {
    expect(error).toMatchObject({ code: "protocol", usage });
  }
});

for (const spelling of ["\\uq", "\\u12q", '\\u123"']) {
  test(`malformed Unicode escape is rejected before completion: ${spelling}`, () => {
    for (const deltas of [[`{"x":"${spelling}`], [...`{"x":"${spelling}`]]) {
      const guard = new CodexRetainedResponse();
      const usage = { ...emptyCodexUsage(), input: 42, output: 7, cache_read: 3 };
      const partial = {
        content: [{ type: "toolCall", id: "call|item", name: "read_file", arguments: {}, partialJson: "" }],
      };
      guard.validate({ type: "start", partial: { content: [] } }, usage);
      guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
      try {
        for (const delta of deltas)
          guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
        throw new Error("expected malformed Unicode escape rejection");
      } catch (error) {
        expect(error).toMatchObject({ code: "protocol", usage });
      }
    }
  });
}

for (const spelling of ["\\\\q", '\\"', "\\/", "\\b", "\\f", "\\n", "\\r", "\\t", "\\u0061"]) {
  test(`valid JSON escape remains accepted across delta splits: ${spelling}`, () => {
    const json = `{"x":"${spelling}"}`;
    const block = {
      type: "toolCall",
      id: "call|item",
      name: "read_file",
      arguments: JSON.parse(json),
      partialJson: json,
    };
    const bytes = Buffer.byteLength(JSON.stringify({ content: [block] }));
    for (const deltas of [[json], [...json]]) {
      const guard = new CodexRetainedResponse(bytes);
      const usage = emptyCodexUsage();
      const partial = { content: [{ ...block, arguments: {}, partialJson: "" }] };
      guard.validate({ type: "start", partial: { content: [] } }, usage);
      guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
      for (const delta of deltas)
        guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
    }
  });
}

for (const [literal, value] of [
  ["false", false],
  ["true", true],
  ["null", null],
] as const) {
  for (let length = 1; length <= literal.length; length++) {
    const prefix = literal.slice(0, length);
    test(`SDK split literal boundary at delta: ${prefix}`, () => {
      const intro = '{"x":"","n":';
      const block = {
        type: "toolCall",
        id: "call|item",
        name: "read_file",
        arguments: { x: "", n: value },
        partialJson: intro + prefix,
      };
      const bytes = Buffer.byteLength(JSON.stringify({ content: [block] }));
      if (prefix === "f") expect(bytes).toBe(136);
      // Exercise both a single delta and every split within the literal.
      for (const deltas of [[intro + prefix], [intro, ...prefix]]) {
        for (const adjustment of [-1, 0, 1]) {
          const guard = new CodexRetainedResponse(bytes + adjustment);
          const usage = { ...emptyCodexUsage(), input: 42, output: 7, cache_read: 3, reasoning: 2 };
          const current = { ...block, arguments: {} as Record<string, unknown>, partialJson: "" };
          const partial = { content: [current] };
          guard.validate({ type: "start", partial: { content: [] } }, usage);
          guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
          for (let index = 0; index < deltas.length; index++) {
            const delta = deltas[index] ?? "";
            current.partialJson += delta;
            // The pinned SDK completes any nonempty literal prefix before emission.
            current.arguments = current.partialJson === intro ? { x: "" } : { x: "", n: value };
            const stream = () =>
              guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
            if (adjustment < 0 && index === deltas.length - 1) {
              try {
                stream();
                throw new Error("expected literal delta rejection");
              } catch (error) {
                expect(error).toMatchObject({ code: "size", usage });
              }
            } else stream();
          }
        }
      }
    });
  }
}

for (const [literal, value] of [
  ["Infinity", Number.POSITIVE_INFINITY],
  ["NaN", Number.NaN],
  ["-Infinity", Number.NEGATIVE_INFINITY],
  ["-NaN", Number.NaN],
] as const) {
  const firstInvalid = literal.startsWith("-") ? 2 : 1;
  for (let length = firstInvalid; length <= literal.length; length++) {
    const prefix = literal.slice(0, length);
    test(`SDK non-JSON literal is rejected at its first unquoted letter: ${prefix}`, () => {
      const intro = '{"x":';
      const json = intro + prefix;
      const block = {
        type: "toolCall",
        id: "call|item",
        name: "read_file",
        arguments: { x: value },
        partialJson: json,
      };
      const bytes = Buffer.byteLength(JSON.stringify({ content: [block] }));
      if (prefix === "I" || prefix === "N") {
        expect(bytes).toBe(117);
        expect(bytes - 3).toBe(114); // The old delta estimate charged one byte instead of null.
      }
      for (const deltas of [[json], [intro, ...prefix], [...json]]) {
        // A separate minus reserves numeric space, so leave room for that
        // accepted delta while requiring protocol rejection at the I/N delta.
        const limits = literal.startsWith("-") ? [bytes + 32] : [bytes - 3, bytes, bytes + 1];
        for (const limit of limits) {
          const guard = new CodexRetainedResponse(limit);
          const usage = { ...emptyCodexUsage(), input: 42, output: 7, cache_read: 3, reasoning: 2 };
          const current = { ...block, arguments: {} as Record<string, unknown>, partialJson: "" };
          const partial = { content: [current] };
          guard.validate({ type: "start", partial: { content: [] } }, usage);
          guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
          let visits = 0;
          let rejected = false;
          for (const delta of deltas) {
            current.partialJson += delta;
            current.arguments = new Proxy(current.partialJson.match(/[IN]/) ? block.arguments : {}, {
              get() {
                visits++;
                throw new Error("growing arguments accessed or serialized");
              },
              ownKeys() {
                visits++;
                throw new Error("growing arguments traversed");
              },
            });
            try {
              guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
            } catch (error) {
              expect(error).toBeInstanceOf(CodexTransportError);
              expect(error).toMatchObject({
                code: "protocol",
                message: "Codex request protocol",
                retryable: false,
                usage,
              });
              if (error instanceof CodexTransportError) expect(error.usage).toBe(usage);
              expect(delta).toMatch(/[IN]/);
              rejected = true;
              break;
            }
            expect(delta).not.toMatch(/[IN]/); // Never accept even the first offending letter.
          }
          expect(rejected).toBe(true);
          expect(visits).toBe(0);
        }
      }
    });
  }
}

for (const spelling of [
  "+1",
  ".1",
  "01",
  "-01",
  "0x10",
  "0b10",
  "0o10",
  "1_000",
  "1n",
  "1.",
  "1e",
  "1e+",
  "1.e2",
  "1+2",
  "--1",
  `0.${"0".repeat(100)}1.2`,
]) {
  test(`non-JSON numeric spelling is rejected across delta splits: ${spelling}`, () => {
    for (const deltas of [[`{"x":${spelling}}`], [...`{"x":${spelling}}`]]) {
      const guard = new CodexRetainedResponse();
      const usage = { ...emptyCodexUsage(), input: 42, output: 7, cache_read: 3, reasoning: 2 };
      const partial = { content: [{ type: "toolCall", arguments: {}, partialJson: "" }] };
      guard.validate({ type: "start", partial: { content: [] } }, usage);
      guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
      try {
        for (const delta of deltas)
          guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
        throw new Error("expected non-JSON number rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(CodexTransportError);
        expect(error).toMatchObject({
          code: "protocol",
          message: "Codex request protocol",
          retryable: false,
        });
        if (error instanceof CodexTransportError) expect(error.usage).toBe(usage);
      }
    }
  });
}

for (const spelling of ["0", "-0", "0.1", "-12.34", "1e+2", "1E-2", "1e999", `0.${"0".repeat(100)}1`]) {
  test(`valid JSON numeric spelling and quoted non-JSON numbers remain accepted: ${spelling}`, () => {
    const json = `{"x":${spelling},"label":"+1 .1 01 0x10 0b10 0o10 1_000 1n 1. 1e 1e+ 1.e2 1+2 --1"}`;
    for (const deltas of [[json], [...json]]) {
      const guard = new CodexRetainedResponse();
      const usage = emptyCodexUsage();
      const partial = { content: [{ type: "toolCall", arguments: {}, partialJson: "" }] };
      guard.validate({ type: "start", partial: { content: [] } }, usage);
      guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
      for (const delta of deltas)
        guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
    }
  });
}

test("quoted Infinity/NaN strings and keys remain accepted across delta splits", () => {
  const argumentsObject = { Infinity: 'Infinity NaN -Infinity -NaN "NaN"', NaN: "Infinity" };
  const json = JSON.stringify(argumentsObject);
  const block = {
    type: "toolCall",
    id: "call|item",
    name: "read_file",
    arguments: argumentsObject,
    partialJson: json,
  };
  const bytes = Buffer.byteLength(JSON.stringify({ content: [block] }));
  for (const deltas of [[json], [...json]]) {
    const guard = new CodexRetainedResponse(bytes);
    const usage = emptyCodexUsage();
    const partial = { content: [{ ...block, arguments: {}, partialJson: "" }] };
    guard.validate({ type: "start", partial: { content: [] } }, usage);
    guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
    for (const delta of deltas)
      guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
    const { partialJson: _scratch, ...canonical } = block;
    guard.validate({ type: "toolcall_end", contentIndex: 0, partial: { content: [canonical] } }, usage);
    guard.validate({ type: "done", message: { content: [canonical] } }, usage);
  }
});

for (const [prefix, value] of [
  ["f", false],
  ["t", true],
  ["n", null],
] as const) {
  test(`SDK-trimmed trailing whitespace retains literal reservation: ${prefix}`, () => {
    for (const trailing of [" ", "\n\t"]) {
      const json = `{"x":"","n":${prefix}`;
      const block = {
        type: "toolCall",
        id: "call|item",
        name: "read_file",
        arguments: { x: "", n: value },
        partialJson: json + trailing,
      };
      const bytes = Buffer.byteLength(JSON.stringify({ content: [block] }));
      for (const adjustment of [-1, 0]) {
        const guard = new CodexRetainedResponse(bytes + adjustment);
        const usage = { ...emptyCodexUsage(), input: 42, output: 7, cache_read: 3 };
        const partial = { content: [{ ...block, arguments: {}, partialJson: "" }] };
        guard.validate({ type: "start", partial: { content: [] } }, usage);
        guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
        guard.validate({ type: "toolcall_delta", contentIndex: 0, delta: json, partial }, usage);
        const stream = () =>
          guard.validate(
            { type: "toolcall_delta", contentIndex: 0, delta: trailing, partial: { content: [block] } },
            usage,
          );
        if (adjustment < 0) {
          try {
            stream();
            throw new Error("expected whitespace delta rejection");
          } catch (error) {
            expect(error).toMatchObject({ code: "size", usage });
          }
        } else stream();
      }
    }
  });
}

for (const adjustment of [-1, 0]) {
  test(`completed mixed SDK literals release reservations: ${adjustment}`, () => {
    const argumentsObject = { values: [false, true, null, { n: null }], label: "false true null" };
    const json = JSON.stringify(argumentsObject);
    const block = {
      type: "toolCall",
      id: "call|item",
      name: "read_file",
      arguments: argumentsObject,
      partialJson: json,
    };
    const bytes = Buffer.byteLength(JSON.stringify({ content: [block] }));
    for (const deltas of [[json], [...json]]) {
      const guard = new CodexRetainedResponse(bytes + adjustment);
      const usage = { ...emptyCodexUsage(), input: 42 };
      const partial = { content: [{ ...block, arguments: {}, partialJson: "" }] };
      guard.validate({ type: "start", partial: { content: [] } }, usage);
      guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
      const stream = () => {
        for (const delta of deltas)
          guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
      };
      if (adjustment < 0) expect(stream).toThrow("Codex request size");
      else {
        stream();
        const { partialJson: _scratch, ...canonical } = block;
        guard.validate({ type: "toolcall_end", contentIndex: 0, partial: { content: [canonical] } }, usage);
        guard.validate({ type: "done", message: { content: [canonical] } }, usage);
      }
    }
  });
}

test("split literal reservations never traverse accumulated SDK arguments", () => {
  const guard = new CodexRetainedResponse();
  const usage = emptyCodexUsage();
  const block = { type: "toolCall", id: "call|item", name: "read_file", arguments: {}, partialJson: "" };
  const partial = { content: [block] };
  guard.validate({ type: "start", partial: { content: [] } }, usage);
  guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
  Object.defineProperty(block.arguments, "toJSON", {
    value() {
      throw new Error("growing arguments serialized");
    },
  });
  for (const delta of '{"l":[')
    guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
  for (let index = 0; index < 10000; index++) {
    for (const delta of "false,true,null,")
      guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
  }
  for (const delta of 'null],"s":"false true null"}')
    guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
});

test("SDK partial false exceeds the default retained limit at toolcall_delta", () => {
  const intro = '{"x":"';
  const suffix = '","n":f';
  const block = {
    type: "toolCall",
    id: "call|item",
    name: "read_file",
    arguments: { x: "", n: false },
    partialJson: intro + suffix,
  };
  const base = Buffer.byteLength(JSON.stringify({ content: [block] }));
  const padding = "a".repeat(Math.floor((MAX_RESPONSE_BYTES - base) / 2) + 1);
  block.arguments.x = padding;
  block.partialJson = intro + padding + suffix;
  const bytes = Buffer.byteLength(JSON.stringify({ content: [block] }));
  expect(bytes).toBeGreaterThan(MAX_RESPONSE_BYTES);
  expect(bytes - 4).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
  const guard = new CodexRetainedResponse();
  const usage = { ...emptyCodexUsage(), input: 42, output: 7, cache_read: 3, reasoning: 2 };
  const current = { ...block, arguments: {} as Record<string, unknown>, partialJson: "" };
  const partial = { content: [current] };
  guard.validate({ type: "start", partial: { content: [] } }, usage);
  guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
  for (let offset = 0; offset < intro.length + padding.length; offset += 60000) {
    const delta = (intro + padding).slice(offset, offset + 60000);
    current.partialJson += delta;
    current.arguments = { x: current.partialJson.slice(intro.length) };
    guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
  }
  current.partialJson += suffix;
  current.arguments = block.arguments;
  try {
    guard.validate({ type: "toolcall_delta", contentIndex: 0, delta: suffix, partial }, usage);
    throw new Error("expected default-limit literal rejection");
  } catch (error) {
    expect(error).toMatchObject({ code: "size", usage });
  }
});

for (const [prefix, value] of [
  ["I", Number.POSITIVE_INFINITY],
  ["N", Number.NaN],
] as const) {
  test(`padded SDK non-JSON literal cannot bypass the default retained limit: ${prefix}`, () => {
    const intro = '{"x":"';
    const suffix = `","n":${prefix}`;
    const padding = "a".repeat(4194237);
    const block = {
      type: "toolCall",
      id: "call|item",
      name: "read_file",
      arguments: { x: padding, n: value },
      partialJson: intro + padding + suffix,
    };
    const bytes = Buffer.byteLength(JSON.stringify({ content: [block] }));
    expect(bytes).toBe(MAX_RESPONSE_BYTES + 1); // 8,388,609 retained bytes.
    expect(bytes - 3).toBe(MAX_RESPONSE_BYTES - 2); // Old estimate: 8,388,606.
    const guard = new CodexRetainedResponse();
    const usage = { ...emptyCodexUsage(), input: 42, output: 7, cache_read: 3, reasoning: 2 };
    const current = { ...block, arguments: {} as Record<string, unknown>, partialJson: "" };
    const partial = { content: [current] };
    guard.validate({ type: "start", partial: { content: [] } }, usage);
    guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
    let visits = 0;
    const argumentsObject: Record<string, unknown> = { x: "" };
    current.arguments = new Proxy(argumentsObject, {
      get() {
        visits++;
        throw new Error("growing arguments accessed or serialized");
      },
      ownKeys() {
        visits++;
        throw new Error("growing arguments traversed");
      },
    });
    const padded = intro + padding;
    for (let offset = 0; offset < padded.length; offset += 60000) {
      const delta = padded.slice(offset, offset + 60000);
      current.partialJson += delta;
      argumentsObject.x = current.partialJson.slice(intro.length);
      guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
    }
    current.partialJson += suffix;
    argumentsObject.n = value;
    try {
      guard.validate({ type: "toolcall_delta", contentIndex: 0, delta: suffix, partial }, usage);
      throw new Error("expected default-limit non-JSON literal rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(CodexTransportError);
      expect(error).toMatchObject({
        code: "protocol",
        message: "Codex request protocol",
        retryable: false,
        usage,
      });
      if (error instanceof CodexTransportError) expect(error.usage).toBe(usage);
    }
    expect(visits).toBe(0);
  });
}

for (const spelling of ["1e3", "1e20", "-1e20", "1e-6", "1.2345678901234567e20"]) {
  test(`SDK numeric canonicalization rejects at delta: ${spelling}`, () => {
    const delta = `{"n":${spelling}}`;
    const block = {
      type: "toolCall",
      id: "call|item",
      name: "read_file",
      arguments: { n: Number(spelling) },
      partialJson: delta,
    };
    const bytes = Buffer.byteLength(JSON.stringify({ content: [block] }));
    if (spelling === "1e3") expect(bytes).toBe(120);
    for (const adjustment of [-1, 0]) {
      const guard = new CodexRetainedResponse(bytes + adjustment);
      const usage = { ...emptyCodexUsage(), input: 42 };
      const partial = { content: [{ ...block, arguments: {}, partialJson: "" }] };
      guard.validate({ type: "start", partial: { content: [] } }, usage);
      guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
      partial.content[0] = block;
      const stream = () => guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
      if (adjustment < 0) {
        try {
          stream();
          throw new Error("expected delta rejection");
        } catch (error) {
          expect(error).toMatchObject({ code: "size", usage });
        }
      } else {
        stream();
        const { partialJson: _scratch, ...canonical } = block;
        guard.validate({ type: "toolcall_end", contentIndex: 0, partial: { content: [canonical] } }, usage);
      }
    }
  });
}

for (const long of [false, true]) {
  for (const split of [false, true]) {
    test(`SDK 25-byte negative number rejects before toolcall_end: long=${long}, split=${split}`, () => {
      // Pair each delimited control with an undelimited regression: short
      // delimited tokens are measured exactly even with the old reservation.
      for (const delimited of [false, true]) {
        // Extra fractional zeros preserve the value; long tokens must stay
        // conservatively reserved even after their delimiter.
        const spelling = `-1.2345678901234567${"0".repeat(long ? 48 + Number(delimited) : Number(delimited))}e-6`;
        const value = Number(spelling);
        expect(Buffer.byteLength(JSON.stringify(value))).toBe(25);
        if (long) expect(spelling.length).toBeGreaterThan(64);
        const intro = '{"x":"';
        const suffix = `","n":${spelling}${delimited ? "}" : ""}`;
        const block = {
          type: "toolCall",
          id: "call|item",
          name: "read_file",
          arguments: { x: "", n: value },
          partialJson: intro + suffix,
        };
        const base = Buffer.byteLength(JSON.stringify({ content: [block] }));
        const padding = "a".repeat((MAX_RESPONSE_BYTES + 1 - base) / 2);
        block.arguments.x = padding;
        block.partialJson = intro + padding + suffix;
        expect(Buffer.byteLength(JSON.stringify({ content: [block] }))).toBe(MAX_RESPONSE_BYTES + 1);
        const guard = new CodexRetainedResponse();
        const usage = { ...emptyCodexUsage(), input: 42, output: 7, cache_read: 3, reasoning: 2 };
        const current = { ...block, arguments: {} as Record<string, unknown>, partialJson: "" };
        const partial = { content: [current] };
        guard.validate({ type: "start", partial: { content: [] } }, usage);
        guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
        const prefix = intro + padding;
        for (let offset = 0; offset < prefix.length; offset += 60000) {
          const delta = prefix.slice(offset, offset + 60000);
          current.partialJson += delta;
          current.arguments = { x: current.partialJson.slice(intro.length) };
          guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
        }
        const deltas = split ? [...suffix] : [suffix];
        for (const delta of deltas.slice(0, -1)) {
          current.partialJson += delta;
          guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
        }
        const delta = deltas[deltas.length - 1] ?? suffix;
        current.partialJson += delta;
        current.arguments = block.arguments; // SDK decodes before emitting.
        try {
          guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
          throw new Error("expected numeric reservation overflow before toolcall_end");
        } catch (error) {
          expect(error).toBeInstanceOf(CodexTransportError);
          expect(error).toMatchObject({ code: "size", retryable: false, usage });
          if (error instanceof CodexTransportError) expect(error.usage).toBe(usage);
        }
      }
    });
  }
}

test("split numeric tokens remain bounded before their delimiter", () => {
  const guard = new CodexRetainedResponse(130);
  const usage = { ...emptyCodexUsage(), input: 42 };
  const partial = {
    content: [{ type: "toolCall", id: "call|item", name: "read_file", arguments: {}, partialJson: "" }],
  };
  guard.validate({ type: "start", partial: { content: [] } }, usage);
  guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
  expect(() => {
    for (const delta of ['{"n":', "1", "e", "2", "0"])
      guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
  }).toThrow();
});

test("mixed escaped strings and exponent numbers exceed the default limit at delta", () => {
  const empty = {
    type: "toolCall",
    id: "call|item",
    name: "read_file",
    arguments: { x: "", n: 1e20 },
    partialJson: '{"x":"","n":1e20}',
  };
  const base = Buffer.byteLength(JSON.stringify({ content: [empty] }));
  const count = Math.floor((MAX_RESPONSE_BYTES - base) / 8) + 1;
  const json = `{"x":"${"\\u0061".repeat(count)}","n":1e20}`;
  const block = { ...empty, arguments: { x: "a".repeat(count), n: 1e20 }, partialJson: json };
  const actual = Buffer.byteLength(JSON.stringify({ content: [block] }));
  expect(actual).toBeGreaterThan(MAX_RESPONSE_BYTES);
  expect(actual - 17).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
  const guard = new CodexRetainedResponse();
  const usage = { ...emptyCodexUsage(), input: 42 };
  guard.validate({ type: "start", partial: { content: [] } }, usage);
  guard.validate(
    {
      type: "toolcall_start",
      contentIndex: 0,
      partial: { content: [{ ...empty, arguments: {}, partialJson: "" }] },
    },
    usage,
  );
  // Require the escaped-string prefix to pass independently of numeric overflow.
  const prefix = json.slice(0, json.lastIndexOf("1e20"));
  for (let i = 0; i < prefix.length; i += 60000)
    guard.validate({ type: "toolcall_delta", contentIndex: 0, delta: prefix.slice(i, i + 60000) }, usage);
  // No toolcall_end: the SDK has not yet discarded scratch.
  try {
    guard.validate({ type: "toolcall_delta", contentIndex: 0, delta: "1e20}" }, usage);
    throw new Error("expected numeric delta overflow");
  } catch (error) {
    expect(error).toBeInstanceOf(CodexTransportError);
    expect(error).toMatchObject({ code: "size", usage });
    if (error instanceof CodexTransportError) expect(error.usage).toBe(usage);
  }
});

test("split and long numeric tokens never traverse SDK arguments", () => {
  const guard = new CodexRetainedResponse();
  const usage = emptyCodexUsage();
  const argumentsObject = {
    toJSON() {
      throw new Error("growing arguments serialized");
    },
  };
  const partial = {
    content: [{ type: "toolCall", id: "call|item", name: "read_file", arguments: {}, partialJson: "" }],
  };
  guard.validate({ type: "start", partial: { content: [] } }, usage);
  guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
  const current = partial.content[0];
  if (!current) throw new Error("missing block");
  current.arguments = argumentsObject;
  for (const delta of [
    '{"n":[-1.2345678901234567e',
    "+",
    "3",
    "0",
    "8",
    ",1e",
    "20",
    ",0.",
    ...Array(10000).fill("0"),
    '1],"s":"1e20"}',
  ])
    guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, usage);
});

for (const type of ["text", "thinking"]) {
  test(`many ${type} deltas never serialize accumulated SDK state`, () => {
    const guard = new CodexRetainedResponse();
    let serializations = 0;
    const block = { text: "" };
    const partial = {
      toJSON() {
        serializations++;
        return { content: [block] };
      },
    };
    guard.validate({ type: "start", partial }, emptyCodexUsage());
    for (let i = 0; i < 10000; i++) {
      block.text += "x";
      guard.validate({ type: `${type}_delta`, delta: "x", partial }, emptyCodexUsage());
    }
    expect(serializations).toBe(1);
    guard.validate({ type: "done", message: partial }, emptyCodexUsage());
    expect(serializations).toBe(2);
  });
}
test("incremental deltas bound retained text, reasoning and tool scratch with usage intact", () => {
  for (const type of ["text", "thinking"]) {
    const guard = new CodexRetainedResponse(100);
    const usage = { ...emptyCodexUsage(), input: 42 };
    guard.validate({ type: "start", partial: { content: [] } }, usage);
    try {
      guard.validate({ type: `${type}_delta`, delta: "x".repeat(101) }, usage);
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toMatchObject({ code: "size", usage });
    }
  }
});
test("completed blocks are inspected once, never revisited by later deltas", () => {
  const guard = new CodexRetainedResponse();
  let visits = 0;
  const content: unknown[] = [];
  const partial = { content };
  guard.validate({ type: "start", partial }, emptyCodexUsage());
  for (let index = 0; index < 100; index++) {
    let text = "";
    const block = {
      toJSON() {
        visits++;
        return { text };
      },
    };
    content.push(block);
    guard.validate({ type: "text_start", contentIndex: index, partial }, emptyCodexUsage());
    for (let delta = 0; delta < 100; delta++) {
      text += "x";
      guard.validate({ type: "text_delta", delta: "x", contentIndex: index, partial }, emptyCodexUsage());
    }
    guard.validate({ type: "text_end", contentIndex: index, partial }, emptyCodexUsage());
  }
  expect(visits).toBe(200);
});
test("block replacement catches opaque signatures and tool argument growth", () => {
  for (const block of [{ thinkingSignature: "x".repeat(101) }, { arguments: { nested: "x".repeat(101) } }]) {
    const guard = new CodexRetainedResponse(100);
    const partial = { content: [{}] };
    guard.validate({ type: "start", partial: { content: [] } }, emptyCodexUsage());
    guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, emptyCodexUsage());
    partial.content[0] = block;
    expect(() =>
      guard.validate({ type: "toolcall_end", contentIndex: 0, partial }, emptyCodexUsage()),
    ).toThrow();
  }
});
test("incremental counters include UTF-8 and JSON escaping", () => {
  for (const delta of ["é", "\n", '"', "\\"]) {
    const guard = new CodexRetainedResponse(3);
    expect(() => guard.validate({ type: "text_delta", delta: delta.repeat(2) }, emptyCodexUsage())).toThrow();
  }
});
test("many SDK-shaped tool deltas never traverse accumulated arguments", () => {
  const guard = new CodexRetainedResponse();
  let visits = 0;
  const block = {
    type: "toolCall",
    id: "call|item",
    name: "read_file",
    partialJson: "",
    arguments: { x: "" },
  };
  const partial = { content: [block] };
  guard.validate({ type: "start", partial: { content: [] } }, emptyCodexUsage());
  guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, emptyCodexUsage());
  Object.defineProperty(block.arguments, "toJSON", {
    value() {
      visits++;
      throw new Error("growing state serialized");
    },
  });
  for (const delta of ['{"x":"', ...Array(10000).fill("a"), '"}']) {
    block.partialJson += delta;
    block.arguments.x += "a";
    guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, emptyCodexUsage());
  }
  expect(visits).toBe(0);
});
for (const text of ["a", "é雪", '\n"\\', String.fromCharCode(0xd83d, 0xde00), String.fromCharCode(0xd800)]) {
  test(`split escaped SDK argument boundary ${JSON.stringify(text)}`, () => {
    const escaped = text
      .split("")
      .map((char) => `${String.fromCharCode(92)}u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join("");
    const encoded = `{"x":"${escaped}"}`;
    const block = { type: "toolCall", arguments: { x: text }, partialJson: encoded };
    const bytes = Buffer.byteLength(JSON.stringify({ content: [block] }));
    const guard = new CodexRetainedResponse(bytes);
    const partial = { content: [{ ...block, arguments: {}, partialJson: "" }] };
    guard.validate({ type: "start", partial: { content: [] } }, emptyCodexUsage());
    guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, emptyCodexUsage());
    for (const delta of encoded)
      guard.validate({ type: "toolcall_delta", contentIndex: 0, delta, partial }, emptyCodexUsage());
    guard.validate(
      { type: "toolcall_end", contentIndex: 0, partial: { content: [block] } },
      emptyCodexUsage(),
    );
  });
}
for (const adjustment of [-1, 0, 1]) {
  test(`streamed SDK escaped arguments boundary ${adjustment}`, () => {
    const json = `{"x":"${(`${String.fromCharCode(92)}u0061`).repeat(600000)}"}`;
    const block = {
      type: "toolCall",
      id: "call|item",
      name: "read_file",
      arguments: { x: "a".repeat(600000) },
      partialJson: json,
    };
    const bytes = Buffer.byteLength(JSON.stringify({ content: [block] }));
    const guard = new CodexRetainedResponse(bytes + adjustment);
    const usage = { ...emptyCodexUsage(), input: 42 };
    const partial = { content: [{ ...block, arguments: {}, partialJson: "" }] };
    guard.validate({ type: "start", partial: { content: [] } }, usage);
    guard.validate({ type: "toolcall_start", contentIndex: 0, partial }, usage);
    const stream = () => {
      for (let i = 0; i < json.length; i += 60000) {
        const delta = json.slice(i, i + 60000);
        const current = partial.content[0];
        if (!current) throw new Error("missing block");
        current.partialJson += delta;
        current.arguments = {
          x: "a".repeat(Math.min(600000, Math.floor(Math.max(0, i + delta.length - 6) / 6))),
        };
        guard.validate({ type: "toolcall_delta", delta, contentIndex: 0, partial }, usage);
      }
      // The SDK drops scratch at toolcall_end, so the streamed counter must
      // enforce the combined boundary before that replacement.
      const { partialJson: _scratch, ...canonical } = block;
      guard.validate({ type: "toolcall_end", contentIndex: 0, partial: { content: [canonical] } }, usage);
    };
    if (adjustment < 0) expect(stream).toThrow();
    else {
      stream();
      const { partialJson: _scratch, ...canonical } = block;
      guard.validate({ type: "done", message: { content: [canonical] } }, usage);
    }
  });
}
test("final serialization enforces exact boundary including signatures and arguments", () => {
  const message = { content: [{ type: "toolCall", arguments: { x: "y" }, thinkingSignature: "opaque" }] };
  const bytes = Buffer.byteLength(JSON.stringify(message));
  new CodexRetainedResponse(bytes).validate({ type: "done", message }, emptyCodexUsage());
  expect(() =>
    new CodexRetainedResponse(bytes - 1).validate({ type: "done", message }, emptyCodexUsage()),
  ).toThrow();
});
