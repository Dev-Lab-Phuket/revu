import { pathToFiletype } from "@opentui/core";
import * as languages from "linguist-languages";
import catalog from "./parser-catalog.json";
// These shipped queries fail on OpenTUI's web-tree-sitter engine. Keep fallback plain.
export const parserExclusions: Readonly<Record<string, string>> = {
  gdscript: "highlight query references missing tool_statement",
  latex: "unsupported three-argument set! predicate",
  typst: "unsupported three-argument set! predicate",
  vimdoc: "unsupported three-argument set! predicate",
  vue: "missing html_tags inheritance and unsupported set! predicate",
  xml: "WASM parser traps on a minimal element",
};
const aliases: Readonly<Record<string, string>> = {
  javascriptreact: "javascript",
  typescriptreact: "tsx",
  csharp: "c_sharp",
  shell: "bash",
  sh: "bash",
  assembly: "asm",
  "c++": "cpp",
  "c#": "c_sharp",
  "common lisp": "commonlisp",
  "emacs lisp": "elisp",
  "objective-c": "objc",
  "protocol buffer": "proto",
  "ssh config": "ssh_config",
  "git config": "git_config",
  "objective c": "objc",
  "objective-c++": "objc",
  "godot resource": "godot_resource",
  qml: "qmljs",
  "tree-sitter query": "query",
  "pip requirements": "requirements",
  "microsoft visual studio solution": "sln",
  "html+erb": "embedded_template",
  "html+ecr": "embedded_template",
  "git rebase todo": "git_rebase",
};

export function canonicalFiletype(name: string): string | undefined {
  const normalized = name.toLowerCase();
  const language = aliases[normalized] ?? normalized.replaceAll("-", "_");
  if (!(catalog.assets as Record<string, unknown>)[language] || parserExclusions[language]) return undefined;
  return language === "tsx" ? "typescriptreact" : language;
}

const extensions = new Map<string, string>();
const basenames = new Map<string, string>();
for (const [name, metadata] of Object.entries(languages) as [
  string,
  { aliases?: readonly string[]; extensions?: readonly string[]; filenames?: readonly string[] },
][]) {
  const filetype = [name, ...(metadata.aliases ?? [])]
    .map(canonicalFiletype)
    .find((value) => value !== undefined);
  if (!filetype) continue;
  for (const extension of metadata.extensions ?? []) {
    if (!extensions.has(extension.toLowerCase())) extensions.set(extension.toLowerCase(), filetype);
  }
  for (const basename of metadata.filenames ?? []) basenames.set(basename.toLowerCase(), filetype);
}
const orderedExtensions = [...extensions].sort(([a], [b]) => b.length - a.length);

export function catalogFiletypeForPath(path: string): string | undefined {
  const normalized = path.replaceAll("\\", "/").toLowerCase();
  const basename = normalized.split("/").pop() ?? "";
  const exact = basenames.get(basename);
  if (exact) return exact;
  // OpenTUI resolves ambiguous extensions consistently with its existing built-ins.
  const native = pathToFiletype(normalized);
  if (native) return canonicalFiletype(native);
  for (const [extension, filetype] of orderedExtensions) {
    if (basename.endsWith(extension)) return filetype;
  }
  return undefined;
}
