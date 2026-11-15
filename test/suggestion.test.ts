import { expect, test } from "bun:test";
import { buildGithubReviewPlan } from "../src/output/github.ts";
import { renderSuggestion, stripSuggestionSection, validateSuggestion } from "../src/output/suggestion.ts";
import type { Finding } from "../src/types.ts";
import { inlineBody, normalizeInlineCommentBody, stripAgentPrompt } from "../src/vcs/provider.ts";

const head = "a".repeat(40);
function finding(overrides: Partial<Finding> = {}): Finding & { fingerprint: string } {
  return {
    id: "id",
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "src/a.ts",
    line: 1,
    title: "Fix",
    body: "Rationale",
    confidence: 0.9,
    verdict: "real",
    fingerprint: "b".repeat(40),
    suggestion_base: "old",
    suggestion: "new",
    ...overrides,
  };
}
function check(
  f = finding(),
  source = "old\n",
  fullHunks = [{ start: 1, end: 2 }],
  addedLines = new Set([1]),
) {
  return validateSuggestion({ finding: f, source, headSha: head, fullHunks, addedLines });
}
function accepted(
  f = finding(),
  source = "old\n",
  fullHunks = [{ start: 1, end: 2 }],
  addedLines = new Set([1]),
) {
  const result = check(f, source, fullHunks, addedLines);
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

test("exact original decoding preserves meaningful blank lines and distinguishes deletion", () => {
  expect(accepted().oldLines).toEqual(["old"]);
  expect(accepted(finding({ suggestion: "" })).newLines).toEqual([]);
  expect(accepted(finding({ suggestion: "\n" })).newLines).toEqual([""]);
  expect(accepted(finding({ suggestion: "a\n\n" })).newLines).toEqual(["a", ""]);
  expect(accepted(finding({ suggestion_base: "", suggestion: "new" }), "\n").oldLines).toEqual([""]);
  expect(check(finding({ suggestion_base: "old\n", suggestion: "old" }))).toEqual({
    ok: false,
    reason: "noop",
  });
  expect(check(finding({ suggestion_base: " old" }))).toEqual({ ok: false, reason: "source" });
  expect(check(finding({ line: 2 }))).toEqual({ ok: false, reason: "source" });
  expect(check(finding({ suggestion_base: "" }), "")).toEqual({ ok: false, reason: "source" });
  expect(accepted(finding({ suggestion_base: "old\n\n", end_line: 2 }), "old\n\n").oldLines).toEqual([
    "old",
    "",
  ]);
  expect(accepted(finding({ suggestion: "old\ninserted" })).newLines).toEqual(["old", "inserted"]);
});

test("eligibility, path, coordinates and head are fail closed", () => {
  for (const source of ["static", "risk"] as const) expect(check(finding({ source })).ok).toBe(false);
  for (const verdict of ["false", "unsure", "n/a"] as const)
    expect(check(finding({ verdict })).ok).toBe(false);
  expect(check(finding({ source: "guidelines", rule_id: "docs:claim" })).ok).toBe(false);
  for (const source of ["correctness", "guidelines", "security"] as const)
    expect(check(finding({ source })).ok).toBe(true);
  for (const file of ["../a", "/a", "a\\b", "a//b", "./a", "a\n", "C:a"])
    expect(check(finding({ file })).ok).toBe(false);
  for (const line of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])
    expect(check(finding({ line })).ok).toBe(false);
  expect(check(finding({ end_line: 0 })).ok).toBe(false);
  const { suggestion_base: _base, ...missing } = finding();
  expect(check(missing)).toEqual({ ok: false, reason: "missing" });
  expect(
    validateSuggestion({
      finding: finding(),
      source: "old",
      headSha: "bad",
      fullHunks: [],
      addedLines: new Set(),
    }),
  ).toEqual({ ok: false, reason: "head" });
});

test("caps measure supplied UTF8 bytes and decoded logical lines without clipping", () => {
  expect(check(finding({ suggestion: "x".repeat(8192) })).ok).toBe(true);
  expect(check(finding({ suggestion: "é".repeat(4097) }))).toEqual({ ok: false, reason: "limit" });
  expect(check(finding({ suggestion: Array(40).fill("x").join("\n") })).ok).toBe(true);
  expect(check(finding({ suggestion: Array(41).fill("x").join("\n") }))).toEqual({
    ok: false,
    reason: "limit",
  });
  const original = "x".repeat(8192);
  expect(check(finding({ suggestion_base: original }), original).ok).toBe(true);
  expect(check(finding({ suggestion_base: `${original}\n` }), `${original}\n`)).toEqual({
    ok: false,
    reason: "limit",
  });
});

test("unsafe source/edit content never gains a generated fence", () => {
  for (const text of [
    "a\r\n",
    "a\u0000",
    "a\u007f",
    "a\u0085",
    "a\u202e",
    "a\u2066",
    "a\ud800",
    "```",
    "~~~",
    "<!-- revu:x -->",
    "revu-agent-prompt:v1",
  ]) {
    expect(check(finding({ suggestion: text })).ok).toBe(false);
    expect(check(finding({ suggestion_base: text }), text).ok).toBe(false);
  }
  expect(check(finding(), "old\r\n").ok).toBe(false);
  expect(check(finding({ suggestion: "\t<hello> 😀  " })).ok).toBe(true);
});

test("native anchor uses one full hunk and added start; valid edits otherwise remain diff only", () => {
  expect(accepted().committable).toBe(true);
  expect(accepted(finding(), "old", [], new Set([1])).committable).toBe(false);
  expect(accepted(finding(), "old", [{ start: 1, end: 2 }], new Set()).committable).toBe(false);
  const multi = finding({ suggestion_base: "old\nnext", end_line: 2 });
  expect(
    accepted(multi, "old\nnext", [
      { start: 1, end: 1 },
      { start: 2, end: 2 },
    ]).committable,
  ).toBe(false);
  expect(accepted(multi, "old\nnext").committable).toBe(true);
  expect(
    accepted(finding(), "old", [
      { start: 1, end: 2 },
      { start: 1, end: 3 },
    ]).committable,
  ).toBe(false);
});

test("both displays derive from immutable checked lines and reject replay/forgery", () => {
  const f = finding({ suggestion: "\tnew  \n\n" });
  const value = accepted(f);
  const rendered = renderSuggestion(value, f);
  expect(rendered).toContain("<summary>Proposed fix</summary>");
  expect(rendered).toContain("not semantic approval");
  expect(rendered).toContain("-old\n+\tnew  \n+");
  expect(rendered).toContain("```suggestion\n\tnew  \n\n```");
  expect(Object.isFrozen(value.newLines)).toBe(true);
  expect(renderSuggestion({ ...value }, f)).toBe("");
  expect(renderSuggestion(value, { ...f, line: 2 })).toBe("");
  expect(renderSuggestion(value, { ...f, suggestion: "other" })).toBe("");
  const deletion = finding({ suggestion: "" });
  expect(renderSuggestion(accepted(deletion), deletion)).toContain("```suggestion\n```");
  const blank = finding({ suggestion: "\n" });
  expect(renderSuggestion(accepted(blank), blank)).toContain("```suggestion\n\n```");
});

test("inline presentation reconstructs original body, preserves prompts and marker identity", () => {
  const f = finding();
  const plain = inlineBody(f);
  const generated = inlineBody(f, accepted(f));
  expect(generated).toContain("Committable suggestion");
  expect(generated.endsWith(`<!-- revu:${f.fingerprint} -->`)).toBe(true);
  expect(stripAgentPrompt(generated)).toBe(stripAgentPrompt(plain));
  expect(generated.slice(generated.indexOf("<!-- revu-agent-prompt:v1 -->"))).toBe(
    plain.slice(plain.indexOf("<!-- revu-agent-prompt:v1 -->")),
  );
  const custom = finding({ custom_agent_name: "Custom" });
  expect(stripAgentPrompt(inlineBody(custom, accepted(custom)))).toBe(stripAgentPrompt(inlineBody(custom)));
  const diffOnly = inlineBody(f, accepted(f, "old", []));
  expect(diffOnly).toContain("Proposed fix");
  expect(diffOnly).not.toContain("Committable suggestion");
  expect(stripAgentPrompt(diffOnly)).toBe(stripAgentPrompt(plain));
  const plan = buildGithubReviewPlan({
    findings: [f],
    inline: [f],
    overflow: [],
    suggestions: new Map([[f.fingerprint, accepted(f)]]),
  });
  expect(plan.comments[0]?.body).toBe(generated);
  expect(plan.comments[0]?.line).toBe(f.line);
});

test("stripper preserves embedded/partial authored sections and legacy output", () => {
  const f = finding();
  const section = renderSuggestion(accepted(f), f);
  const marker = `\n\n<!-- revu:${f.fingerprint} -->`;
  expect(stripSuggestionSection(`body${section}${marker}`)).toBe(`body${marker}`);
  const embedded = `body${section}\nAuthored text${marker}`;
  expect(stripAgentPrompt(embedded)).toBe(embedded);
  const partial = `body${section.replace("</details>", "</details broken>")}${marker}`;
  expect(stripSuggestionSection(partial)).toBe(partial);
  expect(stripAgentPrompt(`authored <details>note</details>${marker}`)).toBe(
    `authored <details>note</details>${marker}`,
  );
});

test("normalization omissions are atomic and ordinary calls stay byte compatible", () => {
  const f = finding();
  expect(inlineBody(f, { ...accepted(f) })).toBe(inlineBody(f));
  const changed = finding({ body: `bad\u0000body${"x".repeat(59500)}` });
  expect(inlineBody(changed, accepted(changed))).toBe(inlineBody(changed));
  const huge = finding({ body: "x".repeat(59500) });
  expect(inlineBody(huge, accepted(huge))).toBe(inlineBody(huge));
  const marker = `\n\n<!-- revu:${f.fingerprint} -->`;
  const manual = `${"x".repeat(59900)}${renderSuggestion(accepted(f), f)}${marker}`;
  const normalized = normalizeInlineCommentBody(manual);
  expect(normalized).not.toContain("revu-suggestion:v1");
  expect(normalized).not.toContain("```suggestion");
  expect(normalized.endsWith(marker)).toBe(true);
});

test("native display is a closed sibling with adjacent caution", () => {
  const f = finding();
  const section = renderSuggestion(accepted(f), f);
  expect(section).toContain(
    "</details>\n\n<details>\n<summary>Committable suggestion</summary>\n\nReview carefully before applying.",
  );
  expect(section).toContain("has not been verified to fix the issue.\n\n```suggestion");
  expect(section.match(/<details>/g)).toHaveLength(2);
  expect(section.match(/<\/details>/g)).toHaveLength(2);
  expect(section).not.toContain("<details open");
});

test("direct normalization preserves custom footer and AI prompt on fallback", () => {
  for (const body of ["bad\u0000body", "x".repeat(59000)]) {
    const f = finding({ body, custom_agent_name: "Custom" });
    const ordinary = inlineBody(f);
    const sanitizedBody = body.replaceAll("\u0000", "");
    const raw =
      ordinary.slice(0, sanitizedBody.length) +
      renderSuggestion(accepted(f), f) +
      ordinary.slice(sanitizedBody.length);
    const input = body.includes("\u0000") ? raw.replace("badbody", "bad\u0000body") : raw;
    expect(normalizeInlineCommentBody(input)).toBe(normalizeInlineCommentBody(ordinary));
    expect(normalizeInlineCommentBody(input)).not.toContain("revu-suggestion:v1");
  }
});

test("exact canonical authored tail strips; near-miss impostors survive", () => {
  const f = finding();
  const section = renderSuggestion(accepted(f), f);
  const marker = `\n\n<!-- revu:${f.fingerprint} -->`;
  expect(stripSuggestionSection(`authored${section}${marker}`)).toBe(`authored${marker}`);
  for (const impostor of [
    section.replace("Review carefully", "Review really carefully"),
    section.replace("<summary>Proposed fix", "<summary>Proposed fixes"),
    section.slice(0, -1),
  ]) {
    const body = `authored${impostor}${marker}`;
    expect(stripSuggestionSection(body)).toBe(body);
  }
  const f2 = finding({ suggestion: "+plus\n-minus" });
  const rendered = renderSuggestion(accepted(f2, "old", []), f2);
  expect(stripSuggestionSection(`body${rendered}${marker}`)).toBe(`body${marker}`);
});

test("blank assertion and deletion diffs are distinct; legitimate revu names are safe", () => {
  expect(accepted(finding({ suggestion_base: "\n" }), "\n").oldLines).toEqual([""]);
  const deletion = finding({ suggestion: "" });
  const blank = finding({ suggestion: "\n" });
  expect(renderSuggestion(accepted(deletion), deletion)).toContain("```diff\n-old\n```");
  expect(renderSuggestion(accepted(blank), blank)).toContain("```diff\n-old\n+\n```");
  expect(
    check(finding({ file: "skills/revu-review/prompt.md", suggestion: "revu-review revu:ordinary" })).ok,
  ).toBe(true);
  expect(check(finding({ file: "skills/\u202erevu-review" })).ok).toBe(false);
  expect(
    validateSuggestion({
      finding: finding(),
      source: "old",
      headSha: head.toUpperCase(),
      fullHunks: [],
      addedLines: new Set(),
    }).ok,
  ).toBe(false);
});

test("body suggestion directives are neutralized but generated native fences survive", () => {
  for (const opener of [
    "```suggestion",
    "```SuGgEsTiOn",
    "``` suggestion",
    "~~~suggestion",
    "  ````  suggestion:-1+2",
    "> ```suggestion",
    "- ~~~ SUGGESTION ",
  ]) {
    const f = finding({ body: `${opener}\ninfo stays\n${"`".repeat(3)}` });
    const ordinary = inlineBody(f);
    expect(ordinary.slice(0, ordinary.indexOf("<!-- revu-agent-prompt:v1 -->"))).not.toMatch(
      /(?:`{3,}|~{3,})[ \t]*suggestion/i,
    );
    expect(ordinary).toContain("info stays");
    expect(inlineBody(f, accepted(f))).toContain("```suggestion\nnew\n```");
  }
  expect(
    inlineBody(finding({ body: "ordinary suggestion prose" })).startsWith("ordinary suggestion prose"),
  ).toBe(true);
});

test("posted bytes cannot activate control-obfuscated body suggestion directives", () => {
  for (const control of ["\u0000", "\f", "\v", "\u007f"]) {
    for (const opener of [
      `\`\`${control}\`suggestion`,
      `\`\`\`${control}suggestion`,
      `\`\`\`sugg${control}estion`,
      `~~${control}~SuGgEsTiOn`,
    ]) {
      const f = finding({ body: `${opener}\nkeep code\n${"`".repeat(3)}` });
      const posted = normalizeInlineCommentBody(inlineBody(f));
      const authored = posted.slice(0, posted.indexOf("<!-- revu-agent-prompt:v1 -->"));
      expect(authored).not.toMatch(/(?:`{3,}|~{3,})[ \t]*suggestion/i);
      expect(authored).toContain("keep code");
      const withEdit = normalizeInlineCommentBody(inlineBody(f, accepted(f)));
      const beforeGenerated = withEdit.slice(0, withEdit.indexOf("<!-- revu-suggestion:v1 -->"));
      expect(beforeGenerated).not.toMatch(/(?:`{3,}|~{3,})[ \t]*suggestion/i);
      expect(withEdit).toContain("```suggestion\nnew\n```");
    }
  }
  const inlineProse = finding({
    body: "use ```suggestion``` fence here; then ~~~ suggestion:-1+2 trailing prose",
  });
  const posted = normalizeInlineCommentBody(inlineBody(inlineProse));
  expect(posted).toContain("use ```text``` fence here; then ~~~ text:-1+2 trailing prose");
});

test("entity-bearing authored fence info tokens fail closed in final posted bytes", () => {
  for (const info of [
    "&#115;uggestion",
    "sugg&#101;stion",
    "&#X73;uggestion",
    "&#32;suggestion",
    "&Tab;suggestion",
    "language&colon;other",
  ]) {
    for (const fence of ["```", "~~~"]) {
      const f = finding({ body: `${fence} \t${info} trailing prose\nkeep code\n${fence}` });
      const posted = normalizeInlineCommentBody(inlineBody(f));
      const authored = posted.slice(0, posted.indexOf("<!-- revu-agent-prompt:v1 -->"));
      expect(authored).toContain(`${fence} \ttext trailing prose`);
      expect(authored).not.toContain(info);
      expect(authored).toContain("keep code");
      const withEdit = normalizeInlineCommentBody(inlineBody(f, accepted(f)));
      const beforeGenerated = withEdit.slice(0, withEdit.indexOf("<!-- revu-suggestion:v1 -->"));
      expect(beforeGenerated).not.toContain(info);
      expect(beforeGenerated).toContain("text trailing prose");
      expect(withEdit).toContain("```suggestion\nnew\n```");
    }
  }
});
