// Development-only: bun run test/tui-parser-audit.ts /absolute/path/to/tree-sitter-wasm/out
// Does not install or download anything. Use exact tree-sitter-wasm 2.0.4 assets.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Language, Parser, Query } from "web-tree-sitter";
import { queryClosure } from "../src/tui/parser-cache.ts";
import catalog from "../src/tui/parser-catalog.json";
import { parserExclusions } from "../src/tui/parsers.ts";
import { parserFixtures } from "./tui-parser-fixtures.ts";

const root = process.argv[2];
if (!root) throw new Error("Pass the local 2.0.4 out directory");
await Parser.init();
const failures: string[] = [];
for (const [language, entry] of Object.entries(catalog.assets)) {
  try {
    for (const asset of Object.values(entry)) {
      const bytes = readFileSync(join(root, asset.path.slice(5)));
      if (
        bytes.length !== asset.size ||
        `sha256-${createHash("sha256").update(bytes).digest("base64")}` !== asset.integrity
      )
        throw new Error("integrity");
    }
    const grammar = await Language.load(join(root, entry.wasm.path.slice(5)));
    const text = queryClosure(language)
      .map((parent) => readFileSync(join(root, parent, "highlights.scm"), "utf8"))
      .join("\n");
    const query = new Query(grammar, text);
    const fixture = parserFixtures[language];
    if (!fixture) throw new Error("missing fixture");
    const parser = new Parser();
    parser.setLanguage(grammar);
    const tree = parser.parse(fixture[0]);
    if (
      !tree ||
      !query
        .captures(tree.rootNode)
        .some((capture) => capture.node.text === fixture[1] && capture.name.startsWith(fixture[2]))
    )
      throw new Error("capture");
    tree.delete();
    parser.delete();
    query.delete();
  } catch (error) {
    failures.push(language);
    console.log(language, String(error));
  }
}
console.log(JSON.stringify({ checked: Object.keys(catalog.assets).length, failures }));
if (failures.filter((name) => !parserExclusions[name] && !["tsx", "typescript"].includes(name)).length)
  process.exitCode = 1;
