import { expect, test } from "bun:test";
import { chunkReviewInput } from "../src/input/chunk.ts";
import { parseDeclarations } from "../src/input/declarations.ts";
import {
  INPUT_PACK_STABLE_BOUNDARY,
  assembleInputPack,
  inputPackCacheParts,
  prepareInputPack,
} from "../src/input/pack.ts";
import type { DiffHunk, ReviewInput } from "../src/types.ts";

for (const tail of [
  ' = "ready"',
  " = 'ready' /* tail comment */",
  " = /[a-z\\/]ready/gi",
  " = `ready`",
  " = `ready\n    literal`",
  ' : "ready"',
  " = `text ${work()} done`",
  ": () => number =\n    fold()",
  ": { callback: () => number }",
  ": Factory<{ callback: () => number }>",
  ": void",
  ": {\n    callback: () => number\n  }",
  "\n    : () => number\n    =\n    fold()",
  ": Factory<{ callback: () => number }>\n    =\n    fold()",
  " = (() => {\n    work();\n  })() +\n    fold()",
  " = ready ?\n    work() :\n    fold()",
  " = factory\n    .fold()",
  " = factory(\n    fold()\n  )",
  " = await\n    fold()",
  " = new\n    fold()",
  " = typeof\n    fold()",
  " = ready &&\n    fold()",
  ": keyof\n    fold",
  ": Result |\n    Other",
  ": () =>\n    Result\n    =\n    fold()",
  " = () =>\n    fold()",
  " = factory\n    /* observed comment */\n    .fold()",
]) {
  test(`semicolonless field ends before observed following members: ${tail}`, async () => {
    const lines = [
      "export class Api {",
      `  private value${tail}`,
      "  real(): void {}",
      "  next: number = 1",
      "  refresh<T>(input: T): T { return input; }",
      "}",
    ];
    const input = addedSource(lines.join("\n"), "use(fold, callback, work, real, next, refresh);");
    expect(
      section(await assembleInputPack(input, new Map()))
        .split("\n")
        .filter((line) => line.includes(" -> ")),
    ).toEqual([
      `a.ts:${12 + tail.split("\n").length - 1} real -> b.ts:20`,
      `a.ts:${13 + tail.split("\n").length - 1} next -> b.ts:20`,
      `a.ts:${14 + tail.split("\n").length - 1} refresh -> b.ts:20`,
    ]);
  });
}
for (const literal of ['"ready"', "'ready'", "/ready/g", "`ready`"]) {
  for (const continuation of ["+", "&&", "? null :", ".", "(", "["]) {
    test(`literal completion does not end continued expression: ${literal}${continuation}`, async () => {
      const close = continuation === "(" ? ");" : continuation === "[" ? "];" : ";";
      const source = [
        "export class Api {",
        `  private value = ${literal} ${continuation}`,
        `    fold()${close}`,
        "  real(): void {}",
        "}",
      ].join("\n");
      expect(
        section(await assembleInputPack(addedSource(source, "use(fold, real);"), new Map()))
          .split("\n")
          .filter((line) => line.includes(" -> ")),
      ).toEqual(["a.ts:13 real -> b.ts:20"]);
    });
  }
}
for (const unfinished of ['"ready', "/ready[", "`text ${work()} unfinished", "`ready"]) {
  test(`unfinished literal cannot release an initializer: ${unfinished}`, async () => {
    const source = ["export class Api {", `  private value = ${unfinished}`, "    fold();", "}"].join("\n");
    expect(section(await assembleInputPack(addedSource(source, "use(fold);"), new Map()))).toBe("");
  });
}

for (const literal of [
  '"ready"',
  "r'ready'",
  "'''ready\ntext'''",
  'r"""ready\ntext"""',
  '"text ${work()} done"',
]) {
  test(`Dart completed literals preserve following member coordinates: ${literal}`, async () => {
    const source = ["class Api {", `  final _value = ${literal};`, "  void real() {}", "}"].join("\n");
    const input = addedSource(source, "use(real, ready, text, done);");
    input.changed_files[0] = "a.dart";
    (input.hunks[0] as DiffHunk).file = "a.dart";
    expect(
      section(await assembleInputPack(input, new Map()))
        .split("\n")
        .filter((line) => line.includes(" -> ")),
    ).toEqual([`a.dart:${12 + literal.split("\n").length - 1} real -> b.ts:20`]);
  });
}
for (const literal of ["'''unfinished", 'r"""unfinished', '"unfinished']) {
  test(`Dart unfinished literal text is not a member: ${literal}`, async () => {
    const input = addedSource(
      ["class Api {", `  final _value = ${literal}`, "  void fake() {}", "}"].join("\n"),
      "use(fake);",
    );
    input.changed_files[0] = "a.dart";
    (input.hunks[0] as DiffHunk).file = "a.dart";
    // Single-line Dart strings recover at newline; only multiline literals hide the next line.
    expect(
      section(await assembleInputPack(input, new Map()))
        .split("\n")
        .filter((line) => line.includes(" -> ")),
    ).toEqual(literal.startsWith('"') ? ["a.dart:12 fake -> b.ts:20"] : []);
  });
}
for (const declaration of [
  "private value: () => number =",
  "private value\n    =",
  "protected value?\n    : () => number\n    =",
  "#value: { callback: () => { result: number }; other: number } =",
  "private value: (input: { callback: () => number }) => { result: number } =",
  "private value: Factory<{ callback: <T = number>(input: T) => T }>\n    =",
  "private value: {\n    callback: () => { result: number };\n  }\n    =",
  "private value: <T = { result: number }>(input: T) => T\n    =",
  "value: () => number =",
  "readonly value?\n    : { callback: () => number }\n    =",
]) {
  test(`multiline field declaration owns initializer: ${declaration}`, async () => {
    const lines = [
      "export class Api {",
      ...declaration.split("\n").map((line) => `  ${line}`),
      "    fold();",
      "  real(): void {}",
      "  optional?<T>(input: T): void;",
      "  public async refresh<T>(",
      "    input: T,",
      "  ): Promise<T> { return input; }",
      "  type: string;",
      "  async(): void {}",
      "}",
    ];
    const input = addedSource(lines.join("\n"), "use(fold, real, optional, refresh, type, async, input);");
    expect(
      section(await assembleInputPack(input, new Map()))
        .split("\n")
        .filter((line) => line.includes(" -> ")),
    ).toEqual(
      [
        [0, "real"],
        [1, "optional"],
        [2, "refresh"],
        [5, "type"],
        [6, "async"],
      ].map(
        ([offset, name]) => `a.ts:${12 + declaration.split("\n").length + Number(offset)} ${name} -> b.ts:20`,
      ),
    );
  });
}

for (const tail of [
  ": {\n    callback: <T = number>(input: T) => { result: T };\n  };",
  ": () => number = (() => {\n    work();\n  })() +\n    fold();",
  ": { result: number } = ({\n    result: work(),\n  }) ||\n    fold();",
]) {
  test(`completed typed member resets declaration and expression state: ${tail}`, async () => {
    const lines = ["export class Api {", `  private value${tail}`, "  real(): void {}", "}"];
    const source = lines.join("\n");
    expect(
      section(await assembleInputPack(addedSource(source, "use(fold, callback, result, real);"), new Map()))
        .split("\n")
        .filter((line) => line.includes(" -> ")),
    ).toEqual([`a.ts:${10 + source.split("\n").length - 2} real -> b.ts:20`]);
  });
}

for (const initializer of [
  "private value =",
  "protected value =",
  "#value =",
  "value =",
  "private value: Value =",
  "private value = ready ? null :",
]) {
  test(`initializer continuation is not a method: ${initializer}`, async () => {
    const input = addedSource(
      ["export class Api {", `  ${initializer}`, "    fold();", "  real(): void {}", "}"].join("\n"),
      "use(fold, real);",
    );
    expect(
      section(await assembleInputPack(input, new Map()))
        .split("\n")
        .filter((line) => line.includes(" -> ")),
    ).toEqual(["a.ts:13 real -> b.ts:20"]);
  });
}
test("nested initializer delimiters do not terminate member expression context", async () => {
  const input = addedSource(
    [
      "export class Api {",
      "  private value = (() => {",
      "    work();",
      "  })() +",
      "    fold();",
      "  real(): void {}",
      "}",
    ].join("\n"),
    "use(fold, real);",
  );
  expect(
    section(await assembleInputPack(input, new Map()))
      .split("\n")
      .filter((line) => line.includes(" -> ")),
  ).toEqual(["a.ts:15 real -> b.ts:20"]);
});
test("async loop regex-only lines leave capacity for executable consumer", async () => {
  const lines = [
    "async function run() {",
    ...Array.from({ length: 24 }, () => "for await (const item of items) /fold/.test(text);"),
    "use(fold);",
    "}",
  ];
  const input = fixture();
  input.hunks[1] = {
    file: "b.ts",
    new_start: 20,
    new_lines: lines.length,
    added_lines: lines.map((_, i) => 20 + i),
    text: `@@ -0,0 +20 @@\n${lines.map((line) => `+${line}`).join("\n")}`,
  };
  expect(
    section(await assembleInputPack(input, new Map()))
      .split("\n")
      .filter((line) => line.includes(" -> ")),
  ).toEqual(["a.ts:10 fold -> b.ts:45"]);
});
for (const suffix of [";", "\nconst jsx = <View/>;"]) {
  test(`const enum advisory name: ${suffix}`, async () => {
    const source = `export const enum Color { Red }${suffix}`;
    expect(parseDeclarations("a.ts", source).status === "ok").toBe(suffix === ";");
    const input = addedSource(source, "use(Color, enum);");
    expect(
      section(await assembleInputPack(input, new Map()))
        .split("\n")
        .filter((line) => line.includes(" -> ")),
    ).toEqual(["a.ts:10 Color -> b.ts:20"]);
  });
}
test("contextual keywords remain public member names", async () => {
  const input = addedSource(
    [
      "export class Api {",
      "  type: string;",
      "  async(): void {}",
      "  public typeOf(): void {}",
      "  private hidden(): void {}",
      "}",
    ].join("\n"),
    "use(type, async, typeOf, hidden);",
  );
  expect(
    section(await assembleInputPack(input, new Map()))
      .split("\n")
      .filter((line) => line.includes(" -> ")),
  ).toEqual(["a.ts:11 type -> b.ts:20", "a.ts:12 async -> b.ts:20", "a.ts:13 typeOf -> b.ts:20"]);
});

for (const condition of [
  "for await (const item of items)",
  "for /* note */ await /* note */ (const item of items)",
  "if (ready)",
  "while (ready)",
  "for (; ready;)",
  "for (const item of items)",
  "if (check((ready)))",
  "if /* note */ (ready)",
]) {
  test(`control parentheses mask regex without losing division: ${condition}`, async () => {
    expect(
      section(await assembleInputPack(fixture(undefined, `${condition} /fold/.test(text);`), new Map())),
    ).toBe("");
    expect(
      section(await assembleInputPack(fixture(undefined, `${condition} size / fold / scale;`), new Map())),
    ).toContain("a.ts:10 fold -> b.ts:20");
  });
}

for (const expression of [
  "check(ready) / fold / scale;",
  "(ready) / fold / scale;",
  "await check(ready) / fold / scale;",
  "object.for(await ready) / fold / scale;",
  "object?.for(await ready) / fold / scale;",
  "object.if(ready) / fold / scale;",
  "object?.while(ready) / fold / scale;",
  "size /* note */ / fold / scale;",
  "size // note\n / fold / scale;",
]) {
  test(`call/group/comment division control: ${expression}`, async () => {
    const input = fixture();
    const lines = expression.split("\n");
    input.hunks[1] = {
      file: "b.ts",
      new_start: 20,
      new_lines: lines.length,
      added_lines: lines.map((_, i) => 20 + i),
      text: `@@ -0,0 +20 @@\n${lines.map((line) => `+${line}`).join("\n")}`,
    };
    expect(section(await assembleInputPack(input, new Map()))).toContain(" fold -> b.ts:");
  });
}

test("control regexes cannot saturate capacity before real consumers", async () => {
  const input = fixture();
  const lines = [
    ...Array.from(
      { length: 24 },
      (_, i) =>
        `${["if (ready)", "while (ready)", "for await (const item of items)"][i % 3]} /fold/.test(text);`,
    ),
    "use(fold);",
  ];
  input.hunks[1] = {
    file: "b.ts",
    new_start: 20,
    new_lines: lines.length,
    added_lines: lines.map((_, i) => 20 + i),
    text: `@@ -0,0 +20 @@\n${lines.map((line) => `+${line}`).join("\n")}`,
  };
  expect(
    section(await assembleInputPack(input, new Map()))
      .split("\n")
      .filter((line) => line.includes(" -> ")),
  ).toEqual(["a.ts:10 fold -> b.ts:44"]);
});

for (const kind of ["class", "interface"]) {
  test(`observed public methods retain scope guards: ${kind}`, async () => {
    const input = addedSource(
      [
        `export ${kind} Api {`,
        "  fold(",
        "    options: Options,",
        "  ): void {",
        "    const local = 1;",
        "  }",
        "  public async refresh<T>(input: T): Promise<T> { return input; }",
        "  optional?(): void;",
        "  private hidden(): void;",
        "  protected secret(): void;",
        "  #internal(): void;",
        "  constructor( public value: Value) {}",
        "}",
      ].join("\n"),
      "use(fold, refresh, optional, options, local, hidden, secret, internal, constructor, value);",
    );
    expect(
      section(await assembleInputPack(input, new Map()))
        .split("\n")
        .filter((line) => line.includes(" -> ")),
    ).toEqual(["a.ts:11 fold -> b.ts:20", "a.ts:16 refresh -> b.ts:20", "a.ts:17 optional -> b.ts:20"]);
  });
}

test("fallback TS public parameters and locals require observed member scope", async () => {
  const input = addedSource(
    "export class Api {\n  constructor(\n    public value: Value,\n  ) {\n    const local = <View/>;\n  }\n  public fold(): void {}\n}",
    "use(value, local, fold);",
  );
  expect(
    section(await assembleInputPack(input, new Map()))
      .split("\n")
      .filter((line) => line.includes(" -> ")),
  ).toEqual(["a.ts:16 fold -> b.ts:20"]);
});

for (const declaration of [
  "export const enum Color { Red }",
  "export namespace Color {",
  "export declare module Color {",
  "export declare namespace Color {",
  "export const enum\n Color {",
]) {
  test(`fallback declaration captures identifier: ${declaration}`, async () => {
    const input = addedSource(
      `${declaration}\nconst jsx = <View/>;`,
      "use(Color, enum, namespace, module, const, import, as);",
    );
    expect(
      section(await assembleInputPack(input, new Map()))
        .split("\n")
        .filter((line) => line.includes(" -> ")),
    ).toEqual(["a.ts:10 Color -> b.ts:20"]);
  });
}
for (const declaration of [
  'export declare module "remote" {',
  'export declare module "remote"\n Remote;',
  "export const enum",
  "export namespace",
  "export declare module",
  "export import Alias = Other;",
  "export { thing as Color };",
]) {
  test(`fallback never invents keyword or string module producers: ${declaration}`, async () => {
    expect(
      section(
        await assembleInputPack(
          addedSource(
            `${declaration}\nconst jsx = <View/>;`,
            "use(remote, Remote, enum, namespace, module, import, as, Alias, Color);",
          ),
          new Map(),
        ),
      ),
    ).toBe("");
  });
}

test("links added implicit-public fields under unchanged exported headers only", async () => {
  for (const kind of ["class", "interface"]) {
    const input = fixture(undefined, "use(fold, hidden, secret, internal, local, nested, concealed);");
    input.hunks[0] = {
      file: "a.ts",
      new_start: 40,
      new_lines: 16,
      added_lines: [42, 43, 44, 45, 47, 49, 54],
      text: [
        "@@ -40,9 +40,16 @@",
        ` export ${kind} Layout`,
        " {",
        "+  readonly fold: Rect;",
        "+  private hidden: Rect;",
        "+  protected secret: Rect;",
        "+  #internal: Rect;",
        "   method() {",
        "+    const local = 1;",
        "     const object = {",
        "+      nested: 1,",
        "     };",
        "   }",
        " }",
        " class Internal {",
        "+  concealed: Rect;",
        " }",
      ].join("\n"),
    };
    const pairs = section(await assembleInputPack(input, new Map()));
    expect(pairs).toContain("a.ts:42 fold -> b.ts:20");
    expect(pairs.match(/ -> /g)).toHaveLength(1);
    (input.hunks[0] as DiffHunk).added_lines = [43, 44, 45, 47, 49, 54];
    expect(section(await assembleInputPack(input, new Map()))).toBe("");
  }
});

test("comment-only references cannot crowd out real consumers", async () => {
  const input = fixture();
  const comments = ["/* fold", ...Array.from({ length: 24 }, () => "fold"), "*/", "// fold"];
  const lines = [...comments, "use(/* fold */ fold);", 'use("https://example.test", fold); // fold'];
  input.hunks[1] = {
    file: "b.ts",
    new_start: 20,
    new_lines: lines.length,
    added_lines: lines.map((_, index) => 20 + index),
    text: `@@ -0,0 +20,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}`,
  };
  const pairs = section(await assembleInputPack(input, new Map()));
  expect(pairs).toContain("a.ts:10 fold -> b.ts:47");
  expect(pairs).toContain("a.ts:10 fold -> b.ts:48");
  expect(pairs.match(/ -> /g)).toHaveLength(2);
});

test("template interpolations retain executable uses at original coordinates", async () => {
  const lines = [
    "const text = `fold",
    "${({ value: fold }).value /* fold */}",
    "${`nested ${fold}`} literal fold",
    '${"fold" /* fold */}',
    "${/* fold */ 1}",
    "\\${fold} escaped",
    "`;",
    "use(fold);",
  ];
  const input = fixture(undefined, lines.join("\n"));
  input.hunks[1] = {
    file: "b.ts",
    new_start: 20,
    new_lines: lines.length,
    added_lines: lines.map((_, index) => 20 + index),
    text: `@@ -0,0 +20,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}`,
  };
  const pairs = section(await assembleInputPack(input, new Map()));
  expect(pairs).toContain("a.ts:10 fold -> b.ts:21");
  expect(pairs).toContain("a.ts:10 fold -> b.ts:22");
  expect(pairs).toContain("a.ts:10 fold -> b.ts:27");
  expect(pairs.match(/ -> /g)).toHaveLength(3);
});

test("template literal text cannot saturate the pair cap before an interpolation", async () => {
  const lines = ["const text = `", ...Array.from({ length: 24 }, () => "fold"), "${fold}`;"];
  const input = fixture();
  input.hunks[1] = {
    file: "b.ts",
    new_start: 20,
    new_lines: lines.length,
    added_lines: lines.map((_, index) => 20 + index),
    text: `@@ -0,0 +20,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}`,
  };
  const pairs = section(await assembleInputPack(input, new Map()));
  expect(pairs).toContain("a.ts:10 fold -> b.ts:45");
  expect(pairs.match(/ -> /g)).toHaveLength(1);
});

test("Dart string interpolations retain executable uses at original coordinates", async () => {
  const lines = [
    'print("literal fold: ${fold()}");',
    "print('literal fold: $fold');",
    'print("${({"key": fold()}).values.first}");',
    'print("${"nested ${fold()}"}");',
    'print("${/* } fold */ fold()}");',
    'print("""literal fold',
    "${fold()}",
    '$fold""");',
    'print("${1} literal fold");',
    'print("${"fold"}");',
    'print("${r"fold ${fold()}"}");',
  ];
  const pairs = section(await assembleInputPack(dartStrings(lines), new Map()));
  expect(pairs.split("\n").filter((line) => line.includes(" -> "))).toEqual(
    [20, 21, 22, 23, 24, 26, 27].map((line) => `a.dart:10 fold -> b.dart:${line}`),
  );
});

for (const interpolation of ["$fold$hinge", "$fold${hinge()}"]) {
  test(`Dart adjacent interpolations retain separate identifiers: ${interpolation}`, async () => {
    const input = dartStrings(['print("""literal fold hinge', interpolation, '""");']);
    const producer = input.hunks[0] as DiffHunk;
    producer.text += "\n+Rect? hinge() => null;";
    producer.new_lines = 2;
    producer.added_lines = [10, 11];
    const pairs = section(await assembleInputPack(input, new Map()));
    expect(pairs.split("\n").filter((line) => line.includes(" -> "))).toEqual([
      "a.dart:10 fold -> b.dart:21",
      "a.dart:11 hinge -> b.dart:21",
    ]);
  });
}

test("Dart literal, escaped-dollar and raw strings are not consumers", async () => {
  const lines = [
    'print("fold");',
    "print('fold');",
    'print("\\$fold \\${fold()}");',
    'print(r"$fold ${fold()}");',
    "print(r'$fold ${fold()}');",
    'print(r"""fold',
    "$fold ${fold()}",
    '""");',
  ];
  expect(section(await assembleInputPack(dartStrings(lines), new Map()))).toBe("");
});

test("lexical state survives gaps", async () => {
  for (const opener of ["/*", `const text = ${String.fromCharCode(96)}`]) {
    const input = fixture(undefined, opener);
    input.hunks.push({
      file: "b.ts",
      new_start: 40,
      new_lines: 3,
      added_lines: [40, 42],
      text: `@@ -40,1 +40,3 @@\n+fold\n ${opener === "/*" ? "*/" : `${String.fromCharCode(96)};`}\n+use(fold);`,
    });
    const pairs = section(await assembleInputPack(input, new Map()));
    expect(pairs).not.toContain("-> b.ts:40");
    expect(pairs).toContain("-> b.ts:42");
  }
});

// One matrix audits emitted operator contexts: regex operands versus division.
const operatorCases: [string, string][] = [
  ...[
    "??",
    "||",
    "&&",
    "|",
    "&",
    "^",
    "+",
    "-",
    "*",
    "**",
    "/",
    "%",
    "<<",
    ">>",
    ">>>",
    "<",
    ">",
    "<=",
    ">=",
    "==",
    "!=",
    "===",
    "!==",
  ].map((token): [string, string] => [token, `use(cached ${token} OPERAND);`]),
  ...[
    "=",
    "+=",
    "-=",
    "*=",
    "**=",
    "/=",
    "%=",
    "<<=",
    ">>=",
    ">>>=",
    "&=",
    "|=",
    "^=",
    "??=",
    "&&=",
    "||=",
  ].map((token): [string, string] => [token, `cached ${token} OPERAND;`]),
  ["!", "use(!OPERAND);"],
  ["~", "use(~OPERAND);"],
  ["?", "use(ready ? OPERAND : null);"],
  [":", "use(ready ? null : OPERAND);"],
  ["=>", "const match = value => OPERAND;"],
  ["(", "use(OPERAND);"],
  ["[", "use([OPERAND]);"],
  [",", "use(null, OPERAND);"],
  [";", "use(null); OPERAND;"],
  ["{", "function match() { OPERAND; }"],
  ["object colon", "use({ pattern: OPERAND });"],
  ["block-end", "if (ready) {} OPERAND;"],
];
for (const [token, expression] of operatorCases) {
  test(`operator regex/division consistency: ${token}`, async () => {
    expect(
      section(
        await assembleInputPack(fixture(undefined, expression.replace("OPERAND", "/fold/")), new Map()),
      ),
    ).toBe("");
    expect(
      section(
        await assembleInputPack(
          fixture(undefined, expression.replace("OPERAND", "size / fold / scale")),
          new Map(),
        ),
      ),
    ).toContain("a.ts:10 fold -> b.ts:20");
  });
}
for (const expression of [
  ...operatorCases
    .filter(([token]) => !["=>", ";", "{", "block-end"].includes(token))
    .map(([, expression]) => expression.replace("OPERAND", "{} / fold / scale")),
  "size / fold / scale",
  "(size) / fold / scale",
  "items[0] / fold / scale",
  "size++ / fold / scale",
  "size-- / fold / scale",
  "object.value / fold / scale",
  "object?.value / fold / scale",
  "(/other/) / fold / scale",
]) {
  test(`value-ending tokens retain division: ${expression}`, async () => {
    expect(section(await assembleInputPack(fixture(undefined, expression), new Map()))).toContain(
      "a.ts:10 fold -> b.ts:20",
    );
  });
}

test("nullish regex operands cannot saturate capacity before a real use", async () => {
  const lines = [...Array.from({ length: 20 }, () => "patterns.push(cached ?? /fold/);"), "use(fold);"];
  const input = fixture();
  input.hunks[1] = {
    file: "b.ts",
    new_start: 20,
    new_lines: lines.length,
    added_lines: lines.map((_, index) => 20 + index),
    text: `@@ -0,0 +20,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}`,
  };
  expect(
    section(await assembleInputPack(input, new Map()))
      .split("\n")
      .filter((line) => line.includes(" -> ")),
  ).toEqual(["a.ts:10 fold -> b.ts:40"]);
});

test("regex bodies are not references, division remains executable", async () => {
  for (const expression of ["/fold/", "/[fold/]+/gi", "/f\\/fold/", "/'/", "/fold/.test(text)"]) {
    const input = fixture();
    input.hunks[1] = {
      file: "b.ts",
      new_start: 20,
      new_lines: 2,
      added_lines: [20, 21],
      text: `@@ -0,0 +20,2 @@\n+const pattern = ${expression};\n+use(fold);`,
    };
    const pairs = section(await assembleInputPack(input, new Map()));
    expect(pairs).not.toContain("-> b.ts:20");
    expect(pairs).toContain("-> b.ts:21");
  }
  expect(
    section(await assembleInputPack(fixture(undefined, "const ratio = size / fold / scale;"), new Map())),
  ).toContain("-> b.ts:20");
});

for (const consumer of [
  "const matches = value => /fold/.test(value);",
  "const pattern = /* explanation */ /fold/;",
  "if (ready) {} /fold/.test(value);",
  "const matches = value => { return /fold/.test(value); };",
]) {
  test(`regex uses executable-token context: ${consumer}`, async () => {
    expect(section(await assembleInputPack(fixture(undefined, consumer), new Map()))).toBe("");
  });
}

for (const consumer of [
  "label: {} /fold/.test(value);",
  "switch (kind) { case 0: {} /fold/.test(value); break; }",
  "switch (kind) { default: {} /fold/.test(value); }",
  "switch (kind) { case ready ? 0 : 1: {} /fold/.test(value); }",
  "outer: inner: { nested: {} } /fold/.test(value);",
  "if (ready) { label: {} /fold/.test(value); }",
  "do { label: {} /fold/.test(value); } while (ready);",
  "try { label: {} } finally {} /fold/.test(value);",
  "const object = { method() { label: {} /fold/.test(value); } };",
  "label /* ? : { */ : /* explanation */ {} /fold/.test(value);",
]) {
  test(`statement colons keep following regex bodies masked: ${consumer}`, async () => {
    expect(section(await assembleInputPack(fixture(undefined, consumer), new Map()))).toBe("");
  });
}

for (const consumer of [
  "const object = { property: {} / fold };",
  "const object = { property: { nested: {} / fold } };",
  "const ratio = ready ? {} / fold : 1;",
  "const ratio = ready ? 1 : {} / fold;",
  "const ratio = ready ? (other ? 1 : 2) : {} / fold;",
  "const object = { property: ready ? {} : {} / fold };",
  "switch (kind) { case ready ? {} / fold : 0: break; }",
  "const object = { ['key']: /* explanation */ {} / fold };",
  'const object = { "key": {} / fold };',
]) {
  test(`expression colons retain object division references: ${consumer}`, async () => {
    expect(section(await assembleInputPack(fixture(undefined, consumer), new Map()))).toContain(
      "a.ts:10 fold -> b.ts:20",
    );
  });
}

test("statement-colon regex references cannot saturate the cap before a real use", async () => {
  const lines = [
    ...Array.from({ length: 24 }, (_, index) =>
      index % 2 ? "switch (kind) { case 0: {} /fold/.test(value); break; }" : "label: {} /fold/.test(value);",
    ),
    "use(fold);",
  ];
  const input = fixture();
  input.hunks[1] = {
    file: "b.ts",
    new_start: 20,
    new_lines: lines.length,
    added_lines: lines.map((_, index) => 20 + index),
    text: `@@ -0,0 +20,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}`,
  };
  const pairs = section(await assembleInputPack(input, new Map()));
  expect(pairs.split("\n").filter((line) => line.includes(" -> "))).toEqual(["a.ts:10 fold -> b.ts:44"]);
});

test("object-literal closing braces retain division references", async () => {
  const consumer = "const ratio = { value: 1 } / fold;";
  expect(section(await assembleInputPack(fixture(undefined, consumer), new Map()))).toContain(
    "a.ts:10 fold -> b.ts:20",
  );
});

test("false regex references cannot saturate the cap before a real consumer", async () => {
  const lines = [
    ...Array.from({ length: 24 }, (_, index) =>
      index % 2
        ? "const pattern = /* explanation */ /fold/;"
        : "const matches = value => /fold/.test(value);",
    ),
    "const ratio = { value: 1 } / fold;",
  ];
  const input = fixture();
  input.hunks[1] = {
    file: "b.ts",
    new_start: 20,
    new_lines: lines.length,
    added_lines: lines.map((_, index) => 20 + index),
    text: `@@ -0,0 +20,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}`,
  };
  const pairs = section(await assembleInputPack(input, new Map()));
  expect(pairs).toContain("a.ts:10 fold -> b.ts:44");
  expect(pairs.match(/ -> /g)).toHaveLength(1);
});

test("single-line strings recover at newline without hiding declarations", async () => {
  for (const file of ["a.tsx", "a.dart"]) {
    for (const quote of ["'", '"']) {
      const input = addedSource(
        `${
          (file.endsWith("dart") ? "" : "<p>Don") + quote
        }t\n${file.endsWith("dart") ? "Rect? fold() => null;" : "export const fold = 1;"}`,
      );
      input.changed_files[0] = file;
      (input.hunks[0] as DiffHunk).file = file;
      expect(section(await assembleInputPack(input, new Map()))).toContain(`${file}:11 fold -> b.ts:20`);
    }
  }
});

test("gapped literal producers stay masked and real declarations recover", async () => {
  for (const opener of ["/*", `const sample = ${String.fromCharCode(96)}`]) {
    const input = fixture(opener, "use(fold, real);");
    input.hunks.push({
      file: "a.ts",
      new_start: 40,
      new_lines: 3,
      added_lines: [40, 42],
      text: `@@ -40,1 +40,3 @@\n+export const fold = 1;\n ${opener === "/*" ? "*/" : `${String.fromCharCode(96)};`}\n+export const real = 1;`,
    });
    const pairs = section(await assembleInputPack(input, new Map()));
    expect(pairs).not.toContain(" fold ->");
    expect(pairs).toContain("a.ts:42 real -> b.ts:20");
  }
});

test("ordinary string recovery and escaped JS continuations preserve consumer coordinates", async () => {
  for (const quote of ["'", '"']) {
    const input = dartStrings([`${quote}literal fold`, "use(fold);"]);
    expect(section(await assembleInputPack(input, new Map()))).toContain("-> b.dart:21");
    input.changed_files[1] = "b.ts";
    (input.hunks[1] as DiffHunk).file = "b.ts";
    expect(section(await assembleInputPack(input, new Map()))).toContain("-> b.ts:21");
    (input.hunks[1] as DiffHunk).text =
      `@@ -0,0 +20,3 @@\n+const text = ${quote}literal ${String.fromCharCode(92)}\n+fold${quote};\n+use(fold);`;
    (input.hunks[1] as DiffHunk).added_lines = [20, 21, 22];
    const pairs = section(await assembleInputPack(input, new Map()));
    expect(pairs).not.toContain("-> b.ts:21");
    expect(pairs).toContain("-> b.ts:22");
  }
});

test("partial Dart scope omits indented locals", async () => {
  const input = dartStrings(["use(fold);"]);
  input.hunks[0] = {
    file: "a.dart",
    new_start: 30,
    new_lines: 1,
    added_lines: [30],
    text: "@@ -30,0 +30 @@\n+  final Rect? fold = choose();",
  };
  expect(section(await assembleInputPack(input, new Map()))).toBe("");
});

test("multiline signature parameters are not public fields", async () => {
  for (const header of ["export interface Api", "export class Api"]) {
    for (const signature of ["load(", "constructor(", "field: ("]) {
      const input = addedSource(
        `${header} {\n  ${signature}\n    options: Options,\n  ): void;\n  fold: Rect;\n}`,
        "use(options, fold);",
      );
      const pairs = section(await assembleInputPack(input, new Map()));
      expect(pairs).not.toContain(" options ->");
      expect(pairs).toContain("a.ts:14 fold -> b.ts:20");
    }
  }
});

function dartStrings(lines: string[]): ReviewInput {
  const input = fixture("Rect? fold() => null;");
  input.changed_files = ["a.dart", "b.dart"];
  (input.hunks[0] as DiffHunk).file = "a.dart";
  input.hunks[1] = {
    file: "b.dart",
    new_start: 20,
    new_lines: lines.length,
    added_lines: lines.map((_, index) => 20 + index),
    text: `@@ -0,0 +20,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}`,
  };
  return input;
}
test("Dart nested comments cannot saturate the pair cap before a real use", async () => {
  const lines = ["/* outer /* inner */", ...Array.from({ length: 24 }, () => "fold"), "*/", "use(fold);"];
  const input = fixture();
  input.changed_files = ["a.ts", "b.dart"];
  input.hunks[1] = {
    file: "b.dart",
    new_start: 20,
    new_lines: lines.length,
    added_lines: lines.map((_, index) => 20 + index),
    text: `@@ -0,0 +20,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}`,
  };
  const pairs = section(await assembleInputPack(input, new Map()));
  expect(pairs).toContain("a.ts:10 fold -> b.dart:46");
  expect(pairs.match(/ -> /g)).toHaveLength(1);
});

test("unchanged block-comment context masks added references", async () => {
  const input = fixture();
  input.hunks[1] = {
    file: "b.ts",
    new_start: 20,
    new_lines: 4,
    added_lines: [21, 23],
    text: "@@ -20,2 +20,4 @@\n /*\n+fold\n */\n+use(fold);",
  };
  const pairs = section(await assembleInputPack(input, new Map()));
  expect(pairs).toContain("a.ts:10 fold -> b.ts:23");
  expect(pairs.match(/ -> /g)).toHaveLength(1);
});

function fixture(producer = "export const fold = 1;", consumer = "use(fold);"): ReviewInput {
  return {
    repo: "repo",
    cwd: "/tmp/worktree",
    mode: "pr",
    base_sha: "base",
    head_sha: "head",
    changed_files: ["a.ts", "b.ts"],
    hunks: [
      { file: "a.ts", text: `@@ -0,0 +10 @@\n+${producer}`, new_start: 10, new_lines: 1, added_lines: [10] },
      { file: "b.ts", text: `@@ -0,0 +20 @@\n+${consumer}`, new_start: 20, new_lines: 1, added_lines: [20] },
    ],
  };
}
function section(pack: string): string {
  return pack.match(/## Producer to consumer pairs\n[\s\S]*?(?=\n## |$)/)?.[0] ?? "";
}
function addedSource(source: string, consumer = "use(fold);"): ReviewInput {
  const input = fixture(undefined, consumer);
  const lines = source.split("\n");
  input.hunks[0] = {
    file: "a.ts",
    text: `@@ -0,0 +10 @@\n${lines.map((line) => `+${line}`).join("\n")}`,
    new_start: 10,
    new_lines: lines.length,
    added_lines: lines.map((_, index) => 10 + index),
  };
  return input;
}

test("links multiline exported declarations at their declaration start", async () => {
  const input = addedSource("export const\n  fold = makeFold();");
  expect(section(await assembleInputPack(input, new Map()))).toContain("a.ts:10 fold -> b.ts:20");
});

test("links implicit public TypeScript members but not private members or method locals", async () => {
  const input = addedSource(
    "export class DeviceLayout {\n  readonly fold: Rect;\n  private hidden: Rect;\n  protected secret: Rect;\n  #internal: Rect;\n  method() {\n    const local = 1;\n  }\n}\nclass Internal {\n  concealed: Rect;\n}",
    "use(layout.fold, hidden, secret, internal, local, concealed);",
  );
  const pairs = section(await assembleInputPack(input, new Map()));
  expect(pairs).toContain("a.ts:11 fold -> b.ts:20");
  expect(pairs.match(/ -> /g)).toHaveLength(1);
});

test("links fields in multiline exported TypeScript headers at exact coordinates", async () => {
  for (const header of ["export class DeviceLayout", "export interface DeviceLayout"]) {
    const input = addedSource(`${header}\n{\n  readonly fold: Rect;\n}`, "use(layout.fold);");
    const pairs = section(await assembleInputPack(input, new Map()));
    expect(pairs).toContain("a.ts:12 fold -> b.ts:20");
    expect(pairs.match(/ -> /g)).toHaveLength(1);
  }
});

test("excludes Dart method locals and control statements but retains public contracts", async () => {
  const input = addedSource(
    "class DeviceLayout\n{\n  final Rect? fold;\n  void refresh()\n  {\n    final local = chooseFold();\n    if (local != null) {\n      final nested = local;\n    }\n  }\n  final Rect? hinge;\n}\nvoid build() {\n  final fold = computeFold();\n  if (fold != null) {}\n}\nRect? computeFold() => null;",
    "use(layout.fold, layout.hinge, local, nested, computeFold); if (ready) {}",
  );
  input.changed_files = ["a.dart", "b.ts"];
  (input.hunks[0] as DiffHunk).file = "a.dart";
  const pairs = section(await assembleInputPack(input, new Map()));
  expect(pairs).toContain("a.dart:12 fold -> b.ts:20");
  expect(pairs).toContain("a.dart:20 hinge -> b.ts:20");
  expect(pairs).toContain("a.dart:26 computeFold -> b.ts:20");
  expect(pairs.match(/ -> /g)).toHaveLength(3);
});

test("retains Dart function scope across separated added spans", async () => {
  const input = addedSource("void build() {", "use(local, fold);");
  input.changed_files = ["a.dart", "b.ts"];
  (input.hunks[0] as DiffHunk).file = "a.dart";
  input.hunks.push({
    file: "a.dart",
    text: "@@ -30,0 +30,3 @@\n+  final local = chooseFold();\n+}\n+Rect? fold() => null;",
    new_start: 30,
    new_lines: 3,
    added_lines: [30, 31, 32],
  });
  const pairs = section(await assembleInputPack(input, new Map()));
  expect(pairs).toContain("a.dart:32 fold -> b.ts:20");
  expect(pairs.match(/ -> /g)).toHaveLength(1);
});

test("recovers Dart public producers after an unobserved closing brace", async () => {
  const input = addedSource("void buildNew() {", "use(fold());");
  input.changed_files = ["a.dart", "b.ts"];
  (input.hunks[0] as DiffHunk).file = "a.dart";
  input.hunks.push({
    file: "a.dart",
    text: "@@ -30,0 +30 @@\n+Rect? fold() => null;",
    new_start: 30,
    new_lines: 1,
    added_lines: [30],
  });
  const pairs = section(await assembleInputPack(input, new Map()));
  expect(pairs).toContain("a.dart:30 fold -> b.ts:20");
  expect(pairs.match(/ -> /g)).toHaveLength(1);
});

test("ignores comment and template exports without hiding adjacent real producers", async () => {
  for (const example of [
    "/*\nexport const fold = 1;\npublic Rect hinge;\n*/",
    "const example = `\nexport const fold = 1;\npublic Rect hinge;\n`;",
  ]) {
    const input = addedSource(`${example}\nexport const real = 1;`, "use(fold, hinge, real);");
    const pairs = section(await assembleInputPack(input, new Map()));
    expect(pairs).toContain("a.ts:14 real -> b.ts:20");
    expect(pairs.match(/ -> /g)).toHaveLength(1);
  }
});

test("links Dart functions with inferred return types", async () => {
  const input = addedSource("makeLayout(Size size) => DeviceLayout(size);", "use(makeLayout(size));");
  input.changed_files = ["a.dart", "b.ts"];
  (input.hunks[0] as DiffHunk).file = "a.dart";
  expect(section(await assembleInputPack(input, new Map()))).toContain("a.dart:10 makeLayout -> b.ts:20");
});

test("links exactly one exported producer and consumer", async () => {
  const pairs = section(await assembleInputPack(fixture(), new Map()));
  expect(pairs).toContain("a.ts:10 fold -> b.ts:20");
  expect(pairs.match(/ -> /g)).toHaveLength(1);
  expect(pairs).toContain("every value shape");
});
test("omits private and unrelated identifier matches and non-added consumers", async () => {
  for (const input of [
    fixture("const fold = 1;"),
    fixture(undefined, "use(folded);"),
    fixture(undefined, "use(other);"),
  ])
    expect(section(await assembleInputPack(input, new Map()))).toBe("");
  const input = fixture();
  (input.hunks[1] as DiffHunk).added_lines = [];
  expect(section(await assembleInputPack(input, new Map()))).toBe("");
});
test("excludes same-file references and supports public typed members", async () => {
  const sameFile = fixture("export const fold = 1; use(fold);", "use(other);");
  expect(section(await assembleInputPack(sameFile, new Map()))).toBe("");
  const typed = fixture("public Rect fold;", "use(fold);");
  (typed.hunks[0] as DiffHunk).file = "a.java";
  typed.changed_files = ["a.java", "b.ts"];
  expect(section(await assembleInputPack(typed, new Map()))).toContain("a.java:10 fold -> b.ts:20");
});

test("links Dart public classes and fields", async () => {
  const input = fixture("class DeviceLayout {", "DeviceLayout layout; use(layout.fold);");
  input.changed_files = ["device_layout.dart", "fold_split.dart"];
  (input.hunks[0] as DiffHunk).file = "device_layout.dart";
  (input.hunks[0] as DiffHunk).text += "\n+  final Rect? fold;\n+}";
  (input.hunks[0] as DiffHunk).added_lines = [10, 11, 12];
  (input.hunks[0] as DiffHunk).new_lines = 3;
  (input.hunks[1] as DiffHunk).file = "fold_split.dart";
  const pairs = section(await assembleInputPack(input, new Map()));
  expect(pairs).toContain("device_layout.dart:10 DeviceLayout -> fold_split.dart:20");
  expect(pairs).toContain("device_layout.dart:11 fold -> fold_split.dart:20");
});
test("caps bytes and pairs deterministically", async () => {
  const input = fixture();
  input.hunks = Array.from({ length: 60 }, (_, index) => ({
    file: `p${String(index).padStart(2, "0")}.ts`,
    text: "@@ -0,0 +1 @@\n+export const fold = 1;",
    new_start: 1,
    new_lines: 1,
    added_lines: [1],
  })).concat([input.hunks[1] as DiffHunk]);
  input.changed_files = input.hunks.map((hunk) => hunk.file);
  const first = section(await assembleInputPack(input, new Map()));
  expect(first).not.toBe("");
  expect(Buffer.byteLength(first)).toBeLessThanOrEqual(2000);
  expect(first.match(/ -> /g)).toHaveLength(20);
  expect(
    section(
      await assembleInputPack(
        { ...input, hunks: [...input.hunks].reverse(), changed_files: [...input.changed_files].reverse() },
        new Map(),
      ),
    ),
  ).toBe(first);
});
test("caps multibyte paths without cutting a pair", async () => {
  const input = fixture();
  input.hunks = Array.from({ length: 12 }, (_, index) => ({
    file: `${"界".repeat(80)}${index}.ts`,
    text: "@@ -0,0 +1 @@\n+export const fold = 1;",
    new_start: 1,
    new_lines: 1,
    added_lines: [1],
  })).concat([input.hunks[1] as DiffHunk]);
  input.changed_files = input.hunks.map((hunk) => hunk.file);
  const pairs = section(await assembleInputPack(input, new Map())).trim();
  expect(Buffer.byteLength(pairs)).toBeLessThanOrEqual(2000);
  expect(pairs).toEndWith("fold -> b.ts:20");
  expect(pairs.match(/ -> /g)?.length).toBeLessThan(12);
});

test("prepared chunks retain identical prefixes and cross-chunk pairs", () => {
  const input = fixture();
  const rules = new Map();
  const chunks = chunkReviewInput(input, rules, { maxFiles: 1, maxDiffLines: 10 });
  const prepared = prepareInputPack(input, rules);
  expect(chunks).toHaveLength(2);
  for (const chunk of chunks) {
    const pack = prepared.render({ chunk });
    expect(pack.startsWith(prepared.prefix)).toBe(true);
    expect(section(pack)).toContain("a.ts:10 fold -> b.ts:20");
    expect(inputPackCacheParts(input, rules, { chunk }).policy_parts.producer_consumer_pairs).toBe(
      inputPackCacheParts(input, rules).policy_parts.producer_consumer_pairs,
    );
  }
});

test("preserves prefix bytes and binds volatile cache identity", async () => {
  const input = fixture();
  const other = fixture(undefined, "use(other);");
  const a = await assembleInputPack(input, new Map());
  const b = await assembleInputPack(other, new Map());
  expect(a.split(INPUT_PACK_STABLE_BOUNDARY)[0]).toBe(b.split(INPUT_PACK_STABLE_BOUNDARY)[0]);
  expect(a.indexOf("## Producer to consumer pairs")).toBeGreaterThan(a.indexOf(INPUT_PACK_STABLE_BOUNDARY));
  expect(inputPackCacheParts(input, new Map()).policy).not.toBe(inputPackCacheParts(other, new Map()).policy);
});
