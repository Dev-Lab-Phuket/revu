import type { AskResult } from "../ask/service.ts";
import { hasUnsafeTextControl } from "../control.ts";
import { GITHUB_COMMENT_BODY_LIMIT } from "../vcs/provider.ts";

/** Literal text is intentional: model Markdown cannot hide sources or forge host markup. */
export function questionText(value: string, max = 4_000): string {
  return [...value.replace(/\r\n?/g, "\n")]
    .filter((char) => !hasUnsafeTextControl(char))
    .slice(0, max)
    .join("")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("@", "＠");
}

function literal(value: string): string {
  let longest = 2;
  for (const match of value.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${value}\n${fence}`;
}

/** Source links come only from Ask's checked citation projection, never answer URLs. */
export function renderQuestionAnswer(result: AskResult, repo: string, stale = false): string {
  const head = result.head_sha;
  if (!head || !/^[a-f0-9]{40}$/i.test(head) || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))
    throw new Error("Question answer identity unavailable.");
  const sections = [`Answer at \`${head.slice(0, 8)}\``];
  if (stale)
    sections.push(
      "Stale answer: the PR head changed while answering; sources refer to the pinned head above.",
    );
  sections.push(literal(questionText(result.answer)));
  const citations = result.citations.slice(0, 16).flatMap((citation) => {
    const path = citation.path;
    const end = citation.end_line ?? citation.line;
    if (
      !path ||
      [...path].length > 1_024 ||
      path.includes("\\") ||
      path.includes(":") ||
      [...path].some((char) => hasUnsafeTextControl(char) || char === "\n" || char === "\t") ||
      path.split("/").some((part) => !part || part === "." || part === "..") ||
      !Number.isSafeInteger(citation.line) ||
      citation.line < 1 ||
      !Number.isSafeInteger(end) ||
      end < citation.line
    )
      return [];
    const encoded = path
      .split("/")
      .map((part) =>
        encodeURIComponent(part).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`),
      )
      .join("/");
    const label = questionText(
      `${path}:${citation.line}${end === citation.line ? "" : `-${end}`}`,
      1_100,
    ).replace(/[\\[\]`]/g, "\\$&");
    return [
      `- [${label}](https://github.com/${repo}/blob/${head}/${encoded}#L${citation.line}${end === citation.line ? "" : `-L${end}`})`,
    ];
  });
  if (citations.length) sections.push(`Sources:\n${citations.join("\n")}`);
  const limitations = result.limitations.slice(0, 16).map((text) => questionText(text, 500));
  if (result.uncited) limitations.push("No validated citations.");
  if (result.dropped_citations || citations.length !== result.citations.length)
    limitations.push("Invalid or excess citations omitted.");
  if (result.answer_truncated || [...result.answer].length > 4_000) limitations.push("Answer truncated.");
  if (limitations.length) sections.push(`Limitations:\n${literal(limitations.join("\n"))}`);
  // Whole-section admission reserves the immutable delivery marker and omission notice.
  const admitted: string[] = [];
  for (const section of sections) {
    if (Buffer.byteLength([...admitted, section].join("\n\n"), "utf8") > GITHUB_COMMENT_BODY_LIMIT - 512) {
      admitted.push("Sections omitted to fit the GitHub comment limit.");
      break;
    }
    admitted.push(section);
  }
  return admitted.join("\n\n");
}
