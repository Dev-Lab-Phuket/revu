import { expect, test } from "bun:test";
import { declarationId, parseDeclarations } from "../src/input/declarations.ts";

test("parses declarations after trivia and inline comments", () => {
  const parsed = parseDeclarations(
    "a.ts",
    "\n// lead\n/* block */\nexport function one() { /* x */ return 1; }\nexport const two = 2;",
  );
  expect(parsed.status).toBe("ok");
  if (parsed.status === "ok") expect(parsed.declarations.map(({ name }) => name)).toEqual(["one", "two"]);
});

test("rejects ambiguous or unsafe top-level syntax", () => {
  for (const source of [
    "const value = /fake function nope/;",
    "function one() {} run();",
    "function one() {} unknown",
    "function one(] {}",
    "const ratio = a / b;",
    "const generic = value < other;",
    "const text = `template`;",
    "@decorator class One {}",
  ])
    expect(parseDeclarations("a.ts", source).status).toBe("unsupported");
});

test("rejects duplicate declaration identifiers", () => {
  expect(parseDeclarations("a.ts", "function same() {}\nfunction same() {}").status).toBe("unsupported");
});

test("records valid imports and declaration metadata for grouping", () => {
  const parsed = parseDeclarations(
    "large.ts",
    [
      "// lead",
      'import value, { item as alias } from "pkg";',
      'import * as namespace from "module";',
      'import { first, second as renamed } from "named";',
      'export function one() { return "fake class Nope {}"; }',
      "export class Two {}",
      "interface Three {}",
      "export enum Four { A }",
      "export type Five = string;",
      "const six = 6;",
    ].join("\n"),
  );
  expect(parsed.status).toBe("ok");
  if (parsed.status !== "ok") return;
  expect(
    parsed.declarations.map(({ kind, name, start, end, exported }) => ({ kind, name, start, end, exported })),
  ).toEqual([
    { kind: "import", name: "pkg", start: 2, end: 2, exported: false },
    { kind: "import", name: "module", start: 3, end: 3, exported: false },
    { kind: "import", name: "named", start: 4, end: 4, exported: false },
    { kind: "function", name: "one", start: 5, end: 5, exported: true },
    { kind: "class", name: "Two", start: 6, end: 6, exported: true },
    { kind: "interface", name: "Three", start: 7, end: 7, exported: false },
    { kind: "enum", name: "Four", start: 8, end: 8, exported: true },
    { kind: "type", name: "Five", start: 9, end: 9, exported: true },
    { kind: "variable", name: "six", start: 10, end: 10, exported: false },
  ]);
  expect(parsed.declarations.every(({ signature }) => signature.length > 0)).toBe(true);
});

test("rejects all unsupported parser fallbacks", () => {
  for (const source of [
    "const element = <div />;",
    "type Generic<T> = T;",
    "export { one };",
    'export * from "pkg";',
    "const one = 1; const two = 2;",
    "run();",
    "function one() {",
  ])
    expect(parseDeclarations("a.ts", source).status).toBe("unsupported");
  expect(parseDeclarations("a.tsx", "function one() {}").status).toBe("unsupported");
});

test("rejects adjacent semicolonless declarations", () => {
  for (const source of [
    "const first = 1\nexport const second = 2;",
    "const first=1\nexport const\n second=2;",
    "const first=1\nexport { first };",
    'const first = "value"\nexport const second=2;',
    "const first = 'value'\nexport const second=2;",
  ])
    expect(parseDeclarations("a.ts", source).status).toBe("unsupported");
});

test("does not mistake delimited multiline initializers for statements", () => {
  const parsed = parseDeclarations(
    "a.ts",
    [
      "const first = [",
      '  "export const fake = 1;",',
      "  /* const hidden = 1; */",
      "];",
      "export const second = 2;",
    ].join("\n"),
  );
  expect(parsed.status).toBe("ok");
});

test("preserves multiline function-expression initializers", () => {
  const parsed = parseDeclarations(
    "a.ts",
    "const callback =\nfunction callback() {};\nexport const second = 2;",
  );
  expect(parsed.status).toBe("ok");
});

test("keeps fake export tokens in comments masked", () => {
  expect(parseDeclarations("a.ts", 'const first = "value" // export const fake\n;').status).toBe("ok");
});

test("ignores declarations inside comments and strings", () => {
  const parsed = parseDeclarations(
    "a.ts",
    '// function fake() {}\nconst text = "class Hidden {}";\n/* enum Nope {} */\nfunction real() {}',
  );
  expect(parsed.status).toBe("ok");
  if (parsed.status === "ok") expect(parsed.declarations.map(({ name }) => name)).toEqual(["text", "real"]);
});

test("keeps declaration surfaces body-free", () => {
  const parsed = parseDeclarations(
    "surfaces.ts",
    [
      "export /* between */ async",
      "function one(",
      "  value: string,",
      "): string {",
      "  implementationSentinel();",
      "}",
      "export class Two extends Base implements Contract { implementationSentinel(); }",
      "export const three: number = implementationSentinel();",
      "function internal() { implementationSentinel(); }",
      "export default function defaulted() { implementationSentinel(); }",
    ].join("\n"),
  );
  expect(parsed.status).toBe("ok");
  if (parsed.status !== "ok") return;
  expect(
    parsed.declarations.map(({ kind, name, start, end, exported, signature }) => ({
      kind,
      name,
      start,
      end,
      exported,
      signature,
    })),
  ).toEqual([
    {
      kind: "function",
      name: "one",
      start: 1,
      end: 6,
      exported: true,
      signature: "export /* between */ async\nfunction one(\n  value: string,\n): string",
    },
    {
      kind: "class",
      name: "Two",
      start: 7,
      end: 7,
      exported: true,
      signature: "export class Two",
    },
    {
      kind: "variable",
      name: "three",
      start: 8,
      end: 8,
      exported: true,
      signature: "export const three;",
    },
    {
      kind: "function",
      name: "internal",
      start: 9,
      end: 9,
      exported: false,
      signature: "function internal()",
    },
    {
      kind: "function",
      name: "defaulted",
      start: 10,
      end: 10,
      exported: true,
      signature: "export default function defaulted()",
    },
  ]);
  expect(parsed.declarations.map(({ id }) => id)).toEqual([
    declarationId("surfaces.ts", "function", "one"),
    declarationId("surfaces.ts", "class", "Two"),
    declarationId("surfaces.ts", "variable", "three"),
    declarationId("surfaces.ts", "function", "internal"),
    declarationId("surfaces.ts", "function", "defaulted"),
  ]);
  expect(parsed.declarations.some(({ signature }) => signature.includes("implementationSentinel"))).toBe(
    false,
  );
});

test("preserves dollar-sign declaration names in exports and semantic IDs", () => {
  const parsed = parseDeclarations(
    "dollar.ts",
    "export function $run() {}\nexport const run$ = 1;\nexport const run = 2;",
  );
  expect(parsed.status).toBe("ok");
  if (parsed.status !== "ok") return;
  expect(parsed.declarations.map(({ name, exported }) => ({ name, exported }))).toEqual([
    { name: "$run", exported: true },
    { name: "run$", exported: true },
    { name: "run", exported: true },
  ]);
  expect(parsed.declarations.map(({ id }) => id)).toEqual([
    declarationId("dollar.ts", "function", "$run"),
    declarationId("dollar.ts", "variable", "run$"),
    declarationId("dollar.ts", "variable", "run"),
  ]);
});

test("rejects multi-binding and destructured variables", () => {
  for (const source of ["export const first = 1, second = 2;", "const { first } = value;"])
    expect(parseDeclarations("a.ts", source).status).toBe("unsupported");
});
