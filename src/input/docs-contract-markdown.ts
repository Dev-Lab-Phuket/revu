import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

const MAX_BYTES = 256 * 1024;
const MAX_VISITS = 8192;
type Node = ReturnType<typeof fromMarkdown> | ReturnType<typeof fromMarkdown>["children"][number];
type Scope = { inherited: boolean; headings: { depth: number; excluded: boolean }[]; adjacentUntil: number };

/** Structural evidence only: returned coordinates still require added-line ownership. */
export function markdownProseLines(
  rows: { line: number; text: string }[],
  excluded: RegExp,
  omit: (key: string, count?: number) => void,
): Set<number> {
  const fail = (key: string) => {
    omit(key);
    return new Set<number>();
  };
  try {
    let bytes = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row || row.line !== i + 1) return fail("markdown_position_unmapped");
      bytes += Buffer.byteLength(row.text) + (i ? 1 : 0);
      if (bytes > MAX_BYTES) return fail("markdown_bytes");
    }
    let source = rows.map((row) => row.text).join("\n");
    // Mask metadata without changing any UTF-16 offset or newline. No YAML interpretation.
    const marker = /^(---|\+\+\+)\s*$/.exec(rows[0]?.text ?? "")?.[1];
    if (marker) {
      const end = rows.findIndex((row, i) => i > 0 && row.text.trim() === marker);
      if (end < 0) return fail("unterminated_front_matter");
      const length = rows.slice(0, end + 1).reduce((n, row) => n + row.text.length + 1, 0);
      source = source.slice(0, length).replace(/[^\r\n]/g, " ") + source.slice(length);
    }
    const blankAfter: number[] = [];
    let nextBlank = rows.length + 1;
    for (let i = rows.length - 1; i >= 0; i--) {
      blankAfter[i] = nextBlank;
      if (!rows[i]?.text.trim()) nextBlank = i + 1;
    }
    const tree = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
    let visits = 0;
    const range = (node: Node) => {
      const start = node.position?.start;
      const end = node.position?.end;
      if (
        !start ||
        !end ||
        !Number.isInteger(start.line) ||
        !Number.isInteger(end.line) ||
        start.line < 1 ||
        end.line < start.line ||
        end.line > rows.length ||
        start.column < 1 ||
        end.column < 1 ||
        start.column > (rows[start.line - 1]?.text.length ?? 0) + 1 ||
        end.column > (rows[end.line - 1]?.text.length ?? 0) + 1
      )
        throw new Error("markdown_position_unmapped");
      return { start: start.line, end: end.line };
    };
    const validate: Node[] = [tree];
    let hiddenFrom = rows.length + 1;
    while (validate.length) {
      const node = validate.pop();
      if (!node) break;
      if (++visits > MAX_VISITS) return fail("markdown_traversal_limit");
      const span = range(node);
      if (node.type === "html") {
        const opener = node.value.lastIndexOf("<!--");
        if (opener >= 0 && node.value.indexOf("-->", opener + 4) < 0)
          hiddenFrom = Math.min(hiddenFrom, span.start);
      }
      if ("children" in node) for (const child of node.children) validate.push(child);
    }
    if (hiddenFrom <= rows.length) omit("markdown_unterminated_comment");
    const isExcluded = (scope: Scope) =>
      scope.inherited || scope.headings.some((heading) => heading.excluded);
    const eligible = new Set<number>();
    const work: { node: Node; scope: Scope }[] = [
      { node: tree, scope: { inherited: false, headings: [], adjacentUntil: 0 } },
    ];
    while (work.length) {
      const item = work.pop();
      if (!item) break;
      const { node, scope } = item;
      const span = range(node);
      if (node.type === "root" || node.type === "blockquote") {
        const childScope =
          node.type === "blockquote"
            ? { inherited: isExcluded(scope), headings: [], adjacentUntil: 0 }
            : scope;
        for (let i = node.children.length - 1; i >= 0; i--) {
          const child = node.children[i];
          if (child) work.push({ node: child, scope: childScope });
        }
        continue;
      }
      if (node.type === "list" || node.type === "html") {
        scope.adjacentUntil = rows[span.end - 1]?.text.trim()
          ? (blankAfter[span.end - 1] ?? rows.length + 1)
          : span.end;
        if (node.type === "list") omit("unsupported_list_structure");
        continue;
      }
      if (node.type !== "heading" && node.type !== "paragraph") continue;
      const blocked = new Set<number>();
      const ordinary = new Set<number>();
      const inline: Node[] = [...node.children].reverse();
      const visible: string[] = [];
      while (inline.length) {
        const child = inline.pop();
        if (!child) break;
        const childSpan = range(child);
        if (child.type === "inlineCode" && childSpan.start === childSpan.end) {
          visible.push(child.value);
          continue;
        }
        if (
          node.type === "heading" &&
          ["link", "linkReference", "image", "imageReference"].includes(child.type)
        ) {
          if ("alt" in child) visible.push(child.alt ?? "");
          if ("children" in child)
            for (let i = child.children.length - 1; i >= 0; i--) {
              const next = child.children[i];
              if (next) inline.push(next);
            }
          continue;
        }
        if (
          [
            "html",
            "inlineCode",
            "link",
            "linkReference",
            "image",
            "imageReference",
            "footnoteReference",
          ].includes(child.type)
        ) {
          for (let line = childSpan.start; line <= childSpan.end; line++) blocked.add(line);
          if (child.type !== "html" && "value" in child) visible.push(child.value);
          continue;
        }
        if ("value" in child) visible.push(child.value);
        if (child.type === "text" && /[a-z]/i.test(child.value)) {
          for (let line = childSpan.start; line <= childSpan.end; line++) {
            const raw = rows[line - 1]?.text ?? "";
            const start = line === childSpan.start ? (child.position?.start.column ?? 1) - 1 : 0;
            const end = line === childSpan.end ? (child.position?.end.column ?? 1) - 1 : raw.length;
            if (/[a-z]/i.test(raw.slice(start, end))) ordinary.add(line);
          }
        }
        if ("children" in child) {
          for (let i = child.children.length - 1; i >= 0; i--) {
            const next = child.children[i];
            if (next) inline.push(next);
          }
        }
      }
      if (node.type === "heading") {
        while (scope.headings.length && (scope.headings.at(-1)?.depth ?? 0) >= node.depth)
          scope.headings.pop();
        scope.headings.push({ depth: node.depth, excluded: excluded.test(visible.join("")) });
        continue;
      }
      if (isExcluded(scope)) continue;
      for (let line = span.start; line <= span.end; line++) {
        if (line >= hiddenFrom || blocked.has(line) || !ordinary.has(line)) continue;
        if (line < scope.adjacentUntil) {
          omit("markdown_adjacent_structure");
          continue;
        }
        eligible.add(line);
      }
    }
    return eligible;
  } catch (error) {
    const key =
      error instanceof Error &&
      ["markdown_traversal_limit", "markdown_position_unmapped"].includes(error.message)
        ? error.message
        : "markdown_parse_failed";
    return fail(key);
  }
}
