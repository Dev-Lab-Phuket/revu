import { expect, test } from "bun:test";
import { findingsLayout } from "../src/tui/findings-layout.ts";

for (const width of [60, 80, 100, 139, 140, 160, 220]) {
  test(`responsive geometry at ${width} columns`, () => {
    const layout = findingsLayout(width, 37, 60);
    expect(layout.workspaceWidth).toBe(Math.min(width, 160));
    expect(layout.wide).toBe(width >= 140);
    if (layout.wide) {
      expect(layout.workspaceWidth - layout.paneWidth).toBe(46);
      expect(layout.excerptRows).toBeGreaterThanOrEqual(8);
    } else {
      expect(layout.listRows).toBeLessThanOrEqual(6);
      expect(layout.listRows + 1 + layout.readingRows).toBe(37);
      expect(layout.excerptRows).toBeGreaterThanOrEqual(6);
    }
    expect(layout.detailRows + layout.excerptRows + 2).toBe(layout.readingRows);
  });
}

test("short terminals reserve one selection row and prioritize one reader", () => {
  const layout = findingsLayout(80, 9, 60);
  expect(layout.short).toBe(true);
  expect(layout.listRows).toBe(1);
  expect(layout.excerptRows + 1).toBe(layout.readingRows);
});

test("tiny geometry either fits a focused reader or allocates no panes", () => {
  for (const width of [80, 160]) {
    for (let available = 0; available <= 5; available++) {
      const layout = findingsLayout(width, available, 60);
      expect(layout.usable).toBe(available >= (layout.wide ? 2 : 4));
      if (!layout.usable) {
        expect(layout.listRows + layout.readingRows + layout.detailRows + layout.excerptRows).toBe(0);
      } else {
        expect(layout.detailRows + 1).toBeLessThanOrEqual(layout.readingRows);
        expect(layout.excerptRows + 1).toBeLessThanOrEqual(layout.readingRows);
        expect(
          layout.wide ? layout.readingRows : layout.listRows + 1 + layout.readingRows,
        ).toBeLessThanOrEqual(available);
      }
    }
  }
});
