import assert from "node:assert/strict";
import { CodeRenderable, LineNumberRenderable, RGBA } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { syntaxStyleForTheme } from "../../src/tui/syntax.ts";
import { contrast, loadTheme } from "../../src/tui/theme.ts";
import { resolveThemePalette } from "../../src/tui/theme-render.ts";

const results = [];
for (const variant of ["light", "dark"] as const) {
  const theme = await loadTheme({ name: "default", variant, capability: "truecolor", env: {} });
  const palette = resolveThemePalette(theme);
  assert.notDeepEqual(palette.finding_bg.toInts(), palette.bg.toInts(), "default tint must remain distinct");
  const setup = await createTestRenderer({ width: 60, height: 5 });
  try {
    const code = new CodeRenderable(setup.renderer, {
      content: "// context\nconst value = 42;\n// context after",
      filetype: "typescript",
      syntaxStyle: syntaxStyleForTheme(palette, setup.renderer.nativeScene),
      fg: palette.fg,
      bg: RGBA.fromValues(0, 0, 0, 0),
      width: 54,
      height: 3,
    });
    const gutter = new LineNumberRenderable(setup.renderer, {
      target: code,
      fg: palette.muted,
      bg: palette.bg,
      lineNumberOffset: 6,
      paddingRight: 1,
      lineColors: new Map([[1, { gutter: palette.finding_bg, content: palette.finding_bg }]]),
    });
    setup.renderer.root.add(gutter);
    await code.treeSitterClient.initialize();
    await setup.flush();
    await code.highlightingDone;
    await setup.flush();
    const frame = setup.captureSpans();
    const row = frame.lines.find((line) =>
      line.spans
        .map((span) => span.text)
        .join("")
        .includes("const value = 42;"),
    );
    assert.ok(row, "native excerpt row must render");
    const keyword = row.spans.find((span) => span.text.includes("const"));
    const number = row.spans.find((span) => span.text.includes("42"));
    assert.ok(keyword);
    assert.ok(number);
    assert.deepEqual(keyword.fg.toInts(), palette.accent.toInts());
    assert.deepEqual(number.fg.toInts(), palette.warning.toInts());
    assert.notDeepEqual(keyword.fg.toInts(), number.fg.toInts());
    assert.deepEqual(keyword.bg.toInts(), palette.finding_bg.toInts());
    assert.deepEqual(number.bg.toInts(), palette.finding_bg.toInts());
    const painted = row.spans.filter(
      (span) => span.bg.toInts().join() === palette.finding_bg.toInts().join(),
    );
    const paintedText = painted.map((span) => span.text).join("");
    assert.match(paintedText.trimStart(), /^8/);
    assert.ok(paintedText.includes("const value = 42;"));
    assert.ok(paintedText.endsWith(" "));
    results.push({
      variant,
      parserInitialized: true,
      keyword: keyword.fg.toInts(),
      number: number.fg.toInts(),
      background: keyword.bg.toInts(),
      ordinary: palette.bg.toInts(),
      contrasts: Object.fromEntries(
        (["fg", "accent", "success", "warning", "info", "heading", "muted"] as const).map((token) => [
          token,
          contrast(theme.colors[token], theme.colors.finding_bg),
        ]),
      ),
    });
  } finally {
    await setup.dispose();
  }
}
console.log(JSON.stringify({ compiled: Bun.main.includes("/$bunfs/") || /~BUN/i.test(Bun.main), results }));
