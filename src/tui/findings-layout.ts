// Findings geometry uses terminal cells; header/footer rows are reserved by the caller.
export function findingsLayout(width: number, available: number, count: number) {
  const workspaceWidth = Math.min(width, 160);
  const wide = workspaceWidth >= 140;
  const paneWidth = wide ? workspaceWidth - 46 : workspaceWidth;
  // A reader needs a heading plus one content row; stacked mode also needs
  // the findings label and selected row. Do not manufacture height below this.
  const usable = available >= (wide ? 2 : 4);
  if (!usable) {
    return {
      workspaceWidth,
      wide,
      paneWidth,
      short: true,
      usable,
      listRows: 0,
      readingRows: 0,
      excerptRows: 0,
      detailRows: 0,
    };
  }
  const short = available < (wide ? 17 : 18);
  const listRows = wide
    ? Math.max(1, available - 1)
    : short
      ? 1
      : Math.min(6, Math.max(1, Math.floor(available / 4)), Math.max(1, count));
  const readingRows = wide ? available : Math.max(1, available - listRows - 1);
  const excerptRows = short
    ? Math.max(1, readingRows - 1)
    : Math.max(wide ? 8 : 6, Math.floor((readingRows - 2) / 2));
  const detailRows = short ? Math.max(1, readingRows - 1) : Math.max(1, readingRows - excerptRows - 2);
  return { workspaceWidth, wide, paneWidth, short, usable, listRows, readingRows, excerptRows, detailRows };
}
