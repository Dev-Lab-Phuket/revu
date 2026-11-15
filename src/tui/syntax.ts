import { type CliRenderer, type RGBA, SyntaxStyle } from "@opentui/core";
import { catalogFiletypeForPath } from "./parsers.ts";
import type { ThemeToken } from "./theme.ts";

export function filetypeForPath(path: string): string | undefined {
  return catalogFiletypeForPath(path);
}

export function syntaxStyleForTheme(
  palette: Readonly<Record<ThemeToken, RGBA>>,
  owner: CliRenderer["nativeScene"],
): SyntaxStyle {
  return SyntaxStyle.fromStyles(
    {
      comment: { fg: palette.muted, italic: true },
      keyword: { fg: palette.accent, bold: true },
      string: { fg: palette.success },
      number: { fg: palette.warning },
      type: { fg: palette.info },
      function: { fg: palette.heading },
      variable: { fg: palette.fg },
    },
    owner,
  );
}
