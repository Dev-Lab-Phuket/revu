import { createHash } from "node:crypto";

export type DeclarationKind = "function" | "class" | "interface" | "type" | "enum" | "variable" | "import";
export interface Declaration {
  id: string;
  kind: DeclarationKind;
  name: string;
  start: number;
  end: number;
  exported: boolean;
  signature: string;
}
export type DeclarationParse =
  | { status: "ok"; declarations: Declaration[] }
  | { status: "unsupported" }
  | { status: "no-declarations" };

const supported = new Set(["ts", "js", "mts", "cts", "mjs", "cjs"]);
const declaration =
  /^(?:(export)\s+)?(?:(default)\s+)?(?:(?:declare|async|abstract)\s+)*(function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)(?=$|[^A-Za-z0-9_$])/;
const imported =
  /^import\s+(?:(?:[A-Za-z_$][\w$]*(?:\s*,\s*(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^{}]*\}))?|\*\s+as\s+[A-Za-z_$][\w$]*|\{[^{}]*\})\s+from\s+)?["']([^"']+)["'];\s*$/;
const statementStart =
  /^(?:export|declare|async|abstract|function|class|interface|type|enum|const|let|var|import)(?=$|[^A-Za-z0-9_$])/;

function hasPendingSemicolonStatement(statement: string): boolean {
  const trimmed = statement.trim();
  const match = declaration.exec(trimmed);
  return (
    !"=,:?+-*/%&|^!~(<[{".includes(trimmed.at(-1) ?? "") &&
    (variableKind(match?.[3]) === "variable" || match?.[3] === "type" || /^import\b/.test(trimmed))
  );
}

function startsSupportedStatement(line: string): boolean {
  return statementStart.test(line.trim());
}

/** ponytail: lexical-only parser; replace with compiler API if supported syntax expands. */
export function parseDeclarations(path: string, source: string): DeclarationParse {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (!supported.has(ext) || /[@<>]/.test(source) || source.includes(String.fromCharCode(96)))
    return { status: "unsupported" };
  const declarations: Declaration[] = [];
  const state = { blockComment: false, quote: "" };
  const stack: string[] = [];
  let start = 0;
  let cleanedStatement = "";
  let sourceStatement = "";
  for (const [index, line] of source.split(/\r?\n/).entries()) {
    const cleaned = maskLine(line, state);
    if (cleaned === undefined) return { status: "unsupported" };
    if (!cleanedStatement.trim() && cleaned.trim()) {
      start = index + 1;
      sourceStatement = "";
    }
    if (
      cleanedStatement.trim() &&
      !stack.length &&
      hasPendingSemicolonStatement(cleanedStatement) &&
      startsSupportedStatement(cleaned)
    )
      return { status: "unsupported" };
    cleanedStatement += `${cleaned}\n`;
    sourceStatement += `${line}\n`;
    let completeAt = -1;
    for (const [column, character] of [...cleaned].entries()) {
      if (completeAt >= 0 && !/\s/.test(character)) return { status: "unsupported" };
      if ("{([".includes(character)) stack.push(character);
      if ("})]".includes(character)) {
        const opener = stack.pop();
        if (!opener || !matches(opener, character)) return { status: "unsupported" };
      }
      if (
        !stack.length &&
        (character === ";" ||
          (character === "}" &&
            /^(?:export\s+)?(?:default\s+)?(?:declare\s+|async\s+|abstract\s+)*(?:function|class|interface|enum)\b/.test(
              cleanedStatement.trim(),
            )))
      )
        completeAt = column;
    }
    if (!cleanedStatement.trim() || stack.length || completeAt < 0) continue;
    if (cleaned.slice(completeAt + 1).trim()) return { status: "unsupported" };
    const item = parseStatement(path, cleanedStatement.trim(), sourceStatement.trim(), start, index + 1);
    if (!item) return { status: "unsupported" };
    declarations.push(item);
    cleanedStatement = "";
    sourceStatement = "";
  }
  if (state.blockComment || state.quote || stack.length || cleanedStatement.trim())
    return { status: "unsupported" };
  if (!declarations.length) return source.trim() ? { status: "unsupported" } : { status: "no-declarations" };
  return new Set(declarations.map((item) => item.id)).size === declarations.length
    ? { status: "ok", declarations }
    : { status: "unsupported" };
}

function parseStatement(
  path: string,
  cleaned: string,
  signature: string,
  start: number,
  end: number,
): Declaration | undefined {
  const importMatch = imported.exec(signature);
  if (importMatch) return make(path, "import", importMatch[1] ?? "", start, end, false, signature);
  const match = declaration.exec(cleaned);
  const kind = variableKind(match?.[3]);
  const name = match?.[4];
  if (!match || !kind || !name || (match[2] && !match[1])) return undefined;
  if (match[2] && kind !== "function" && kind !== "class") return undefined;
  if (
    (["function", "class", "interface", "enum"] as DeclarationKind[]).includes(kind)
      ? !/}\s*$/.test(cleaned)
      : !/;\s*$/.test(cleaned)
  )
    return undefined;
  const surface = declarationSurface(kind, cleaned, signature, match[0].length);
  return surface ? make(path, kind, name, start, end, Boolean(match[1]), surface) : undefined;
}

function declarationSurface(
  kind: DeclarationKind,
  cleaned: string,
  source: string,
  nameEnd: number,
): string | undefined {
  if (kind === "import" || kind === "type") return source;
  if (kind === "variable")
    return hasTopLevelComma(cleaned) ? undefined : `${source.slice(0, nameEnd).trim()};`;
  if (kind === "class" || kind === "interface" || kind === "enum") return source.slice(0, nameEnd).trim();
  const body = bodyStart(cleaned);
  return body < 0 ? undefined : source.slice(0, body).trim();
}

function bodyStart(source: string): number {
  let depth = 0;
  for (let index = source.length - 1; index >= 0; index--) {
    if (source[index] === "}") depth++;
    else if (source[index] === "{" && --depth === 0) return index;
  }
  return -1;
}

function hasTopLevelComma(source: string): boolean {
  const stack: string[] = [];
  for (const character of source) {
    if ("{([".includes(character)) stack.push(character);
    else if ("})]".includes(character)) stack.pop();
    else if (character === "," && !stack.length) return true;
  }
  return false;
}

function make(
  path: string,
  kind: DeclarationKind,
  name: string,
  start: number,
  end: number,
  exported: boolean,
  signature: string,
): Declaration {
  return { id: declarationId(path, kind, name), kind, name, start, end, exported, signature };
}

function maskLine(line: string, state: { blockComment: boolean; quote: string }): string | undefined {
  let result = "";
  for (let index = 0; index < line.length; index++) {
    const character = line[index] ?? "";
    const next = line[index + 1] ?? "";
    if (state.blockComment) {
      result += " ";
      if (character === "*" && next === "/") {
        state.blockComment = false;
        result += " ";
        index++;
      }
    } else if (state.quote) {
      if (character.charCodeAt(0) === 92) {
        result += "  ";
        index++;
      } else if (character === state.quote) {
        state.quote = "";
        result += "x";
      } else result += " ";
    } else if (character === "/" && next === "*") {
      state.blockComment = true;
      result += "  ";
      index++;
    } else if (character === "/" && next === "/") {
      return result + " ".repeat(line.length - index);
    } else if (character === "/") return undefined;
    else if (character === "'" || character === '"') {
      state.quote = character;
      result += " ";
    } else result += character;
  }
  return result;
}

function matches(opener: string, closer: string): boolean {
  return opener + closer === "{}" || opener + closer === "()" || opener + closer === "[]";
}
function variableKind(value: string | undefined): DeclarationKind | undefined {
  return value === "const" || value === "let" || value === "var"
    ? "variable"
    : (value as DeclarationKind | undefined);
}
export function declarationId(path: string, kind: DeclarationKind, name: string): string {
  return createHash("sha256")
    .update(JSON.stringify(["revu-declaration/v1", path, kind, name]))
    .digest("hex");
}
