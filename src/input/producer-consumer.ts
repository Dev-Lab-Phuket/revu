import pairsPrompt from "../../prompts/producer-consumer.md" with { type: "text" };
import type { ReviewInput } from "../types.ts";
import { parseDeclarations } from "./declarations.ts";

export const producerConsumerPrompt = pairsPrompt;

interface AddedRow {
  file: string;
  line: number;
  text: string;
  added: boolean;
  literalOpen?: boolean;
}

/** Diff-only advisory references, not resolved calls; no filesystem or index reads. */
export function renderProducerConsumerPairs(input: ReviewInput): string {
  const rows = new Map<string, AddedRow>();
  const changed = new Set(input.changed_files);
  for (const hunk of input.hunks) {
    if (!changed.has(hunk.file)) continue;
    const added = new Set(hunk.added_lines);
    let line = hunk.new_start;
    for (const text of hunk.text.split(/\r?\n/)) {
      if (text.startsWith("@@") || text.startsWith("\\")) continue;
      if (text.startsWith("+") || text.startsWith(" ")) {
        const row = {
          file: hunk.file,
          line,
          text: text.slice(1),
          added: text.startsWith("+") && added.has(line),
        };
        const key = JSON.stringify([row.file, row.line, row.text]);
        row.added ||= rows.get(key)?.added ?? false;
        rows.set(key, row);
      }
      if (text.startsWith("+") || text.startsWith(" ")) line++;
    }
  }
  const ordered = [...rows.values()].sort((a, b) =>
    a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.text.localeCompare(b.text),
  );
  // Carry observed lexical state across gaps, without inventing missing text.
  // An unseen terminator may cause conservative omission; a gap is not proof
  // that an observed multiline literal or comment ended.
  for (const file of new Set(ordered.map((row) => row.file))) {
    const fileRows = ordered.filter((row) => row.file === file);
    const mask = maskNonCode(fileRows.map((row) => row.text).join("\n"), file.endsWith(".dart"));
    const code = mask.code.split("\n");
    for (const [index, row] of fileRows.entries()) {
      row.text = code[index] ?? "";
      row.literalOpen = mask.openLines.has(index);
    }
  }
  const references = new Map<string, AddedRow[]>();
  for (const span of sourceSpans(ordered)) {
    const masked = span.map((row) => row.text);
    for (const [index, row] of span.entries()) {
      if (!row.added) continue;
      for (const name of new Set(masked[index]?.match(/[A-Za-z_$][\w$]*/g) ?? [])) {
        const list = references.get(name) ?? [];
        list.push(row);
        references.set(name, list);
      }
    }
  }
  const pairs: string[] = [];
  const seen = new Set<string>();
  const render = (items: string[]) => pairsPrompt.trim().replace("{{pairs}}", () => items.join("\n"));
  for (const { producer, name } of publicProducers(ordered)) {
    for (const consumer of references.get(name) ?? []) {
      if (consumer.file === producer.file) continue;
      const pair = `${producer.file}:${producer.line} ${name} -> ${consumer.file}:${consumer.line}`;
      if (seen.has(pair)) continue;
      seen.add(pair);
      if (Buffer.byteLength(render([...pairs, pair]), "utf8") > 2_000) continue;
      pairs.push(pair);
      if (pairs.length === 20) return render(pairs);
    }
  }
  return pairs.length ? render(pairs) : "";
}

/** Context establishes lexical scope but never becomes a producer or consumer. */
function sourceSpans(rows: AddedRow[]): AddedRow[][] {
  const spans: AddedRow[][] = [];
  for (const row of rows) {
    const span = spans.at(-1);
    const previous = span?.at(-1);
    if (previous?.file === row.file && previous.line + 1 === row.line) span?.push(row);
    else spans.push([row]);
  }
  return spans;
}

// Longest spelling first. This is the lexer's operator/expression-start table,
// not a grammar: delimiters and conditional/object colons retain local handling.
const operatorStartsExpression: Readonly<Record<string, boolean>> = {
  ">>>=": true,
  "===": true,
  "!==": true,
  "**=": true,
  "<<=": true,
  ">>=": true,
  ">>>": true,
  "??=": true,
  "&&=": true,
  "||=": true,
  "=>": true,
  "??": true,
  "?.": false,
  "++": false,
  "--": false,
  "&&": true,
  "||": true,
  "**": true,
  "<<": true,
  ">>": true,
  "<=": true,
  ">=": true,
  "==": true,
  "!=": true,
  "+=": true,
  "-=": true,
  "*=": true,
  "/=": true,
  "%=": true,
  "&=": true,
  "|=": true,
  "^=": true,
  "=": true,
  "+": true,
  "-": true,
  "*": true,
  "/": true,
  "%": true,
  "<": true,
  ">": true,
  "!": true,
  "~": true,
  "&": true,
  "|": true,
  "^": true,
  ".": false,
  "?": true,
  ":": true,
  "(": true,
  "[": true,
  ",": true,
  ";": true,
  "{": true,
  ")": false,
  "]": false,
};
const compoundOperators = Object.keys(operatorStartsExpression).filter((token) => token.length > 1);

/** Mask non-code without moving any lexical coordinates. */
function maskNonCode(source: string, dart = false): { code: string; openLines: Set<number> } {
  const masked = source.split("");
  const openLines = new Set<number>();
  // Completion is syntax, not an identifier or a delimiter. Preserve it at
  // the observed closing coordinate, including literal types and regex flags.
  const complete = (index: number) => {
    masked[index] = "§";
  };
  const lineAt: number[] = [];
  let line = 0;
  for (const [index, character] of source.split("").entries()) {
    lineAt[index] = line;
    if (character === "\n") line++;
  }
  const stack: {
    kind: "code" | "template";
    depth: number;
    quote?: string;
    raw?: boolean;
    previous?: string;
    braces?: boolean[];
    contexts?: { delimiter: string; object: boolean; conditionals: number; control?: boolean }[];
    controlKeyword?: boolean;
  }[] = [{ kind: "code", depth: 0 }];
  const blank = (index: number) => {
    if (source[index] !== "\n") masked[index] = " ";
    else if (stack.some((entry) => entry.kind === "template")) openLines.add(lineAt[index] ?? 0);
  };
  for (let i = 0; i < source.length; i++) {
    const frame = stack.at(-1);
    const char = source[i];
    const line = lineAt[i] ?? 0;
    if (char === "\n" && stack.some((entry) => entry.kind === "template")) openLines.add(line);
    if (frame?.kind === "template") {
      if (char === "\n" && frame.quote?.length === 1) {
        stack.pop();
        continue;
      }
      blank(i);
      const quote = frame.quote ?? "`";
      if (!frame.raw && char === "\\") {
        if (i + 1 < source.length) blank(++i);
      } else if (source.startsWith(quote, i)) {
        for (let end = i + quote.length; i + 1 < end; ) blank(++i);
        complete(i);
        stack.pop();
      } else if (!frame.raw && char === "$" && source[i + 1] === "{") {
        i++;
        stack.push({ kind: "code", depth: 1 });
      } else if (dart && !frame.raw && char === "$" && /[A-Za-z_]/.test(source[i + 1] ?? "")) {
        // Keep only the executable identifier, not the interpolation marker.
        while (/\w/.test(source[i + 1] ?? "")) i++;
      }
      continue;
    }
    if (char === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") blank(i++);
      i--;
    } else if (char === "/" && source[i + 1] === "*") {
      let depth = 1;
      blank(i);
      blank(++i);
      while (depth > 0 && i + 1 < source.length) {
        i++;
        if (dart && source[i] === "/" && source[i + 1] === "*") {
          depth++;
          blank(i);
          blank(++i);
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth--;
          blank(i);
          blank(++i);
        } else blank(i);
      }
    } else if (
      !dart &&
      char === "/" &&
      (!frame?.previous ||
        operatorStartsExpression[frame.previous] === true ||
        /^(?:return|throw|case|yield|block-end)$/.test(frame.previous))
    ) {
      // A regex is a value; comment branches leave executable context intact.
      if (frame) frame.previous = "value";
      // Expression-start slash: mask escapes and character classes together.
      let characterClass = false;
      blank(i);
      while (i + 1 < source.length && source[i + 1] !== "\n") {
        const next = source[++i];
        blank(i);
        if (next === "\\") {
          if (i + 1 < source.length) blank(++i);
        } else if (next === "[") characterClass = true;
        else if (next === "]") characterClass = false;
        else if (next === "/" && !characterClass) {
          while (/[a-z]/i.test(source[i + 1] ?? "")) blank(++i);
          complete(i);
          break;
        }
      }
      if (masked[i] !== "§") openLines.add(line);
    } else if (dart && (char === '"' || char === "'" || (char === "r" && /['"]/.test(source[i + 1] ?? "")))) {
      if (frame) frame.previous = "value";
      const raw = char === "r";
      if (raw) blank(i++);
      const delimiter = source[i] ?? "";
      const quote = source.startsWith(delimiter.repeat(3), i) ? delimiter.repeat(3) : delimiter;
      for (let end = i + quote.length; i < end; i++) blank(i);
      i--;
      stack.push({ kind: "template", depth: 0, quote, raw });
    } else if (char === '"' || char === "'") {
      if (frame) frame.previous = "value";
      blank(i);
      while (i + 1 < source.length) {
        if (source[i + 1] === "\n") break;
        const next = source[++i];
        blank(i);
        if (next === "\\") {
          if (i + 1 < source.length) blank(++i);
          if (source[i] === "\n") openLines.add(lineAt[i] ?? 0);
        } else if (next === char) {
          complete(i);
          break;
        }
      }
      if (masked[i] !== "§") openLines.add(lineAt[i] ?? 0);
    } else if (char === "`") {
      if (frame) frame.previous = "value";
      blank(i);
      stack.push({ kind: "template", depth: 0 });
    } else if (frame && char && !/\s/.test(char)) {
      const previous = frame.previous ?? "";
      // Delimiter-local executable context: no source lookbehind and no literal
      // or comment tokens. A conditional colon consumes only its own question;
      // otherwise only an observed object scope can introduce a property value.
      frame.contexts ??= [{ delimiter: "", object: false, conditionals: 0 }];
      const context = frame.contexts.at(-1);
      const operator = compoundOperators.find((token) => source.startsWith(token, i));
      if (operator) {
        frame.previous = operator;
        i += operator.length - 1;
      } else if (char === "?") {
        if (context) context.conditionals++;
        frame.previous = "?";
      } else if (char === ":") {
        if (context && context.conditionals > 0) {
          context.conditionals--;
          frame.previous = ":";
        } else frame.previous = context?.object ? ":" : "block-end";
      } else if (char === "(" || char === "[") {
        frame.contexts.push({
          delimiter: char,
          object: false,
          conditionals: 0,
          control: char === "(" && frame.controlKeyword === true,
        });
        frame.previous = char;
      } else if (char === ")" || char === "]") {
        if (context?.delimiter === (char === ")" ? "(" : "[")) frame.contexts.pop();
        frame.previous = char === ")" && context?.control ? "block-end" : char;
      } else if (char === "{") {
        // Only observed expression introducers establish object-literal braces.
        // Arrow bodies and unknown/partial scopes remain statement boundaries.
        frame.braces ??= [];
        const object =
          (operatorStartsExpression[previous] === true && !["=>", ";", "{"].includes(previous)) ||
          /^(?:return|yield)$/.test(previous);
        frame.braces.push(object);
        frame.contexts.push({ delimiter: "{", object, conditionals: 0 });
        if (frame.depth > 0) frame.depth++;
        frame.previous = "{";
      } else if (char === "}") {
        frame.previous = frame.braces?.pop() ? "value" : "block-end";
        if (context?.delimiter === "{") frame.contexts.pop();
        if (frame.depth > 0 && --frame.depth === 0) stack.pop();
      } else if (/[A-Za-z_$0-9]/.test(char)) {
        const start = i;
        while (/[\w$]/.test(source[i + 1] ?? "")) i++;
        frame.previous = source.slice(start, i + 1);
        frame.controlKeyword =
          (frame.previous === "await" && previous === "for" && frame.controlKeyword === true) ||
          (/^(?:if|while|for|with|switch|catch)$/.test(frame.previous) && ![".", "?."].includes(previous));
        continue;
      } else frame.previous = char;
      frame.controlKeyword = false;
    }
  }
  if (stack.some((entry) => entry.kind === "template")) openLines.add(line);
  return { code: masked.join(""), openLines };
}

/** Parse contiguous source spans before falling back to partial signatures. */
function publicProducers(rows: AddedRow[]): { producer: AddedRow; name: string }[] {
  const result: { producer: AddedRow; name: string }[] = [];
  for (const span of sourceSpans(rows)) {
    const first = span[0];
    if (!first) continue;
    const source = span.map((row) => row.text).join("\n");
    // Rows share the file-level lexical mask, retaining source coordinates.
    const masked = source;
    const parsed = parseDeclarations(first.file, source);
    if (parsed.status === "ok") {
      for (const item of parsed.declarations) {
        const producer = span[item.start - 1];
        // The chunk parser can classify semicolon-terminated const enums as a
        // variable named enum. Correct only this advisory projection.
        const constEnum = /^\s*export\s+(?:declare\s+)?const\s+enum\s+([A-Za-z_$][\w$]*)/.exec(
          span
            .slice(item.start - 1, item.end)
            .map((row) => row.text)
            .join("\n"),
        );
        if (item.exported && producer) result.push({ producer, name: constEnum?.[1] ?? item.name });
      }
    } else {
      // Module names must be observed on the keyword line: a masked quoted
      // module name must not let whitespace consume an identifier on the next.
      const exported =
        /^[ \t]*export\s+(?:default\s+)?(?:(?:declare|async|abstract)\s+)*(?:(?:function|class|interface|type|const\s+enum|enum|namespace|const|let|var)\s+|module[ \t]+)([A-Za-z_$][\w$]*)/gm;
      for (const match of masked.matchAll(exported)) {
        const producer = span[source.slice(0, match.index).split("\n").length - 1];
        if (producer && match[1] && !declarationKeywords.test(match[1]))
          result.push({ producer, name: match[1] });
      }
      // TS members require the observed container/parameter guards below.
      if (!/\.(?:dart|ts|mts|cts|tsx)$/.test(first.file)) {
        for (const [index, line] of masked.split("\n").entries()) {
          const producer = span[index];
          if (producer) for (const name of publicNames(producer.file, line)) result.push({ producer, name });
        }
      }
    }
    const dart = first.file.endsWith(".dart");
    if (!dart && !/\.(?:ts|mts|cts|tsx)$/.test(first.file)) continue;
    // Gaps can hide closing braces: scope from a prior span is unknown.
    // Infer only the minimum opening depth required by this span's own
    // closing braces, so locals before an observed close remain nested.
    let balance = 0;
    let minimum = 0;
    for (const character of masked) {
      if (character === "{") balance++;
      else if (character === "}") minimum = Math.min(minimum, --balance);
    }
    let depth = -minimum;
    let parens = 0;
    let brackets = 0;
    let publicDepth: number | undefined;
    let pendingPublic = false;
    let memberInitializer = false;
    let pendingField = false;
    let typeAngles = 0;
    let previousMemberLine = "";
    for (const [index, line] of masked.split("\n").entries()) {
      const producer = span[index];
      if (!producer) continue;
      const publicHeader = dart
        ? /^\s*(?:(?:abstract|base|final|sealed|interface)\s+)*(?:class|enum|mixin)\b/.test(line)
        : /^\s*export\s+(?:default\s+)?(?:abstract\s+)?(?:class|interface)\b/.test(line);
      if (depth === 0 && publicHeader) pendingPublic = true;
      // At an observed next-member boundary, ASI can end a completed field.
      // Never release on an unfinished assignment/type/operator or inside a
      // delimiter: a call-shaped next line may still belong to the initializer.
      if (
        !dart &&
        (pendingField || memberInitializer) &&
        depth === publicDepth &&
        parens === 0 &&
        brackets === 0 &&
        typeAngles === 0 &&
        !span[index - 1]?.literalOpen &&
        (/[\w$)}\]§]$/.test(previousMemberLine) || (pendingField && /[^=]>$/.test(previousMemberLine))) &&
        !(
          memberInitializer
            ? /\b(?:await|new|typeof|void|delete|instanceof|in|satisfies|as|yield)$/
            : /\b(?:typeof|keyof|readonly|infer|extends)$/
        ).test(previousMemberLine) &&
        /^\s*(?:(?:public|private|protected|static|readonly|declare|abstract|override|accessor|async)\s+)*#?[A-Za-z_$][\w$]*[?!]?\s*(?::|=(?!>)|;|(?:<[^;=(){}]+>\s*)?\()/.test(
          line,
        )
      ) {
        pendingField = false;
        memberInitializer = false;
      }
      if (
        dart &&
        parens === 0 &&
        (depth === publicDepth || (depth === 0 && (first.line === 1 || /^\S/.test(line))))
      ) {
        for (const name of publicNames(first.file, line)) result.push({ producer, name });
      } else if (
        !dart &&
        !memberInitializer &&
        !pendingField &&
        publicDepth !== undefined &&
        depth === publicDepth &&
        parens === 0
      ) {
        const member =
          /^\s*(?:(?:public|static|readonly|declare|abstract|override|accessor|async)\s+)*([A-Za-z_$][\w$]*)\??\s*(?::|=|;|(?:<[^;=(){}]+>\s*)?\()/.exec(
            line,
          );
        if (member?.[1] && member[1] !== "constructor") result.push({ producer, name: member[1] });
      }
      // A field owns its declaration/type until a top-level assignment begins
      // the initializer. Carry both phases across observed lines; type arrows
      // and nested type defaults are not assignments. Initializer delimiters
      // are tracked separately from generic type angles.
      if (
        !dart &&
        depth === publicDepth &&
        parens === 0 &&
        brackets === 0 &&
        !pendingField &&
        !memberInitializer &&
        /^\s*(?:(?:public|private|protected|static|readonly|declare|abstract|override|accessor)\s+)*#?[A-Za-z_$][\w$]*[?!]?\s*(?::|=(?!>)|;|$)/.test(
          line,
        )
      )
        pendingField = true;
      for (const [column, character] of [...line].entries()) {
        const memberTop = depth === publicDepth && parens === 0 && brackets === 0;
        if (pendingField && !memberInitializer) {
          if (character === "<") typeAngles++;
          else if (character === ">" && line[column - 1] !== "=") typeAngles = Math.max(0, typeAngles - 1);
          else if (memberTop && typeAngles === 0 && character === "=" && line[column + 1] !== ">") {
            memberInitializer = true;
            pendingField = false;
          }
        }
        if (character === "[") brackets++;
        else if (character === "]") brackets = Math.max(0, brackets - 1);
        else if (character === ";" && memberTop && typeAngles === 0) {
          memberInitializer = false;
          pendingField = false;
        } else if (character === "(") parens++;
        else if (character === ")") parens = Math.max(0, parens - 1);
        else if (character === "{") {
          depth++;
          if (pendingPublic) {
            publicDepth = depth;
            pendingPublic = false;
          }
        } else if (character === "}") depth--;
      }
      if (line.trim()) previousMemberLine = line.trimEnd();
      // An unseen terminator leaves initializer context conservatively pending.
      if (publicDepth !== undefined && depth < publicDepth) {
        publicDepth = undefined;
        memberInitializer = false;
        pendingField = false;
        typeAngles = 0;
      }
    }
  }
  const positions = new Map(rows.map((row, index) => [row, index]));
  return result
    .filter(({ producer }) => producer.added)
    .sort(
      (a, b) =>
        (positions.get(a.producer) ?? 0) - (positions.get(b.producer) ?? 0) || a.name.localeCompare(b.name),
    );
}

const declarationKeywords =
  /^(?:const|let|var|function|class|interface|type|enum|namespace|module|import|as|export|default|declare|async|abstract|public|private|protected)$/;

function publicNames(file: string, text: string): string[] {
  const parsed = parseDeclarations(file, text);
  if (parsed.status === "ok")
    return parsed.declarations.filter((item) => item.exported).map((item) => item.name);
  // The chunk parser rejects partial declarations and non-JS/TS. Diff hints
  // use a lexical fallback without relaxing chunk-parser guarantees.
  const line = text.trim();
  if (/^(?:\/\/|\/\*|\*|#)/.test(line) || /\b(?:private|protected)\b/.test(line)) return [];
  const publicMember =
    /^public\s+(?:(?:static|final|readonly|async|abstract|override|virtual)\s+)*(?:[A-Za-z_$][\w$]*(?:<[^;=(){}]+>)?\??\s+)([A-Za-z_$][\w$]*)\s*(?:[;=(:]|=>)/.exec(
      line,
    );
  if (publicMember?.[1]) return [publicMember[1]];
  const explicit =
    /^(?:export\s+(?:default\s+)?|public\s+)(?:(?:static|async|abstract|declare|readonly)\s+)*(?:(?:function|class|interface|type|const\s+enum|enum|namespace|module|const|let|var)\s+)?([A-Za-z_$][\w$]*)/.exec(
      line,
    );
  if (explicit?.[1] && !declarationKeywords.test(explicit[1])) return [explicit[1]];
  if (
    !file.endsWith(".dart") ||
    /^(?:if|for|while|switch|catch|do|try|finally|assert|return|throw|new|await|else|case)\b/.test(line)
  )
    return [];
  const dart =
    /^(?:(?:abstract|base|final|sealed|interface|mixin)\s+)*(?:class|enum|mixin|typedef)\s+([A-Za-z]\w*)/.exec(
      line,
    ) ??
    /^(?:(?:static|late|final|const|external)\s+)*(?:[A-Za-z_]\w*(?:<[^;=(){}]+>)?\??\s+)(?:get\s+)?([A-Za-z]\w*)\s*(?:[;=({]|=>)/.exec(
      line,
    );
  const inferred = /^(?:(?:static|external)\s+)*([A-Za-z]\w*)\s*\([^;{}]*\)\s*(?:async\s*)?(?:=>|\{)/.exec(
    line,
  );
  return dart?.[1] ? [dart[1]] : inferred?.[1] ? [inferred[1]] : [];
}
