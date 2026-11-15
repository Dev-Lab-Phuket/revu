import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { createTextMeasure } from "../src/tui/text-width.ts";
import { wrapLines } from "../src/tui/view.ts";

test("native width policies preserve every grapheme when wrapping and changing policy", async () => {
  const session = await createTestRenderer({ width: 60, height: 10 });
  const ctx = Object.create(session.renderer);
  let policy = "wcwidth";
  Object.defineProperty(ctx, "widthMethod", { get: () => policy });
  const metrics = createTextMeasure(ctx);
  try {
    const text = "界👩‍💻🙂é".repeat(30);
    for (const next of ["wcwidth", "unicode", "wcwidth"]) {
      policy = next;
      expect(metrics.measure("👩‍💻")).toBe(policy === "wcwidth" ? 4 : 2);
      for (const width of [4, 7, 60, 160]) {
        const rows = wrapLines([{ text }], width, metrics.measure);
        expect(rows.map((row) => row.text).join("")).toBe(text);
        for (const row of rows) expect(metrics.measure(row.text)).toBeLessThanOrEqual(width);
        expect(
          rows
            .map((row) => row.text)
            .join("|")
            .replaceAll("👩‍💻", ""),
        ).not.toMatch(/[👩💻‍]/u);
      }
    }
  } finally {
    metrics.dispose();
    metrics.dispose(); // Native view/buffer destroy contracts are idempotent.
    await session.dispose();
  }
});
