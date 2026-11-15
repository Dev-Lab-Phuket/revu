import * as languages from "linguist-languages";
import catalog from "../src/tui/parser-catalog.json";
import { catalogFiletypeForPath, parserExclusions } from "../src/tui/parsers.ts";

const reachable = new Set<string>();
for (const metadata of Object.values(languages) as {
  name: string;
  aliases?: readonly string[];
  extensions?: readonly string[];
  filenames?: readonly string[];
}[]) {
  for (const path of [
    ...(metadata.extensions ?? []).map((ext) => `example${ext}`),
    ...(metadata.filenames ?? []),
  ]) {
    const filetype = catalogFiletypeForPath(path);
    if (filetype) reachable.add(filetype === "typescriptreact" ? "tsx" : filetype);
  }
}
console.log(
  JSON.stringify(
    {
      reachable: [...reachable].sort(),
      notDetected: Object.keys(catalog.assets).filter(
        (name) => !reachable.has(name) && !parserExclusions[name],
      ),
    },
    null,
    2,
  ),
);
