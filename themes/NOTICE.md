# Theme notices

Bundled themes reproduce or adapt colors from third-party open-source
palettes. Each project's colors are used under its own stated license,
credited separately below. revu is not endorsed by, and has no affiliation
with, any of these projects.

"revu contrast adaptation" below means: a color's lightness was shifted from
the source project's published hex, keeping the same hue and saturation,
solely to clear this project's WCAG floors (foreground colors >= 4.5:1
against background; muted text >= 3:1; body text against the selected-row
background >= 4.5:1). No adaptation changes a color's hue family, and no
adaptation is claimed to still be the upstream project's own published value.

## Tokyo Night
- Source: folke/tokyonight.nvim, https://github.com/folke/tokyonight.nvim
- License: MIT, https://github.com/folke/tokyonight.nvim/blob/main/LICENSE
- Copyright: folke and tokyonight.nvim contributors
- `themes/tokyonight.json` dark variant (Storm) reproduces the project's
  published palette (background, foreground, blue/primary, cyan/accent, and
  the red/yellow/green/blue1 status and diff colors).
- The light variant is a revu contrast-adapted companion in the same hue
  family. It is **not** a reproduction of the project's own "Tokyo Night
  Day" theme -- Day's exact published hex values were not sourced for this
  file, so the light colors here are revu originals derived from the dark
  hues, not an upstream palette.
- revu contrast adaptation: dark `textMuted` and `diffContext` were
  lightened from source hex to clear the WCAG floors; all light-variant
  colors were derived by revu, not copied from an upstream light theme.

## Catppuccin
- Source: catppuccin/palette, https://github.com/catppuccin/palette
- License: MIT, https://github.com/catppuccin/palette/blob/main/LICENSE
- Copyright: Catppuccin org and contributors
- `themes/catppuccin.json` reproduces the official Mocha (dark) and Latte
  (light) palettes.
- revu contrast adaptation: Latte `primary`, `accent`, `warning`,
  `success`, `info`, `diffAdded`, and `diffContext` were darkened from
  source hex to clear the WCAG floors.

## Gruvbox
- Source: morhetz/gruvbox, https://github.com/morhetz/gruvbox
- License: MIT, https://github.com/morhetz/gruvbox/blob/master/LICENSE
- Copyright: Pavel Pertsev (morhetz) and gruvbox contributors
- `themes/gruvbox.json` reproduces the official dark (bright accents) and
  light (faded accents) medium-contrast palettes.
- revu contrast adaptation: dark `error`/`diffRemoved`, and light
  `accent`/`warning`/`success`/`diffAdded`/`diffContext`, were nudged
  from source hex to clear the WCAG floors.

## Dracula
- Source: dracula/dracula-theme (spec), https://github.com/dracula/dracula-theme,
  https://draculatheme.com
- License: MIT, https://github.com/dracula/dracula-theme/blob/master/LICENSE
- Copyright: Dracula Theme and contributors
- `themes/dracula.json` dark variant reproduces the official spec palette.
- Dracula publishes no official light theme. The light variant here is a
  **revu contrast-adapted light companion**: base tones inverted, and
  Dracula's purple/cyan/pink/green hue identity preserved and deepened for
  light-background contrast. It is a revu original derivative, not a
  Dracula project artifact, and must not be read as an official or
  endorsed Dracula theme.
- revu contrast adaptation: dark `diffContext`, and light `success`/
  `diffAdded`, were nudged from their initial hex to clear the WCAG floors.

## Nord
- Source: nordtheme/nord, https://github.com/nordtheme/nord,
  https://www.nordtheme.com
- License: MIT, https://github.com/nordtheme/nord/blob/develop/LICENSE.md
- Copyright: Sven Greb (arcticicestudio) and Nord contributors
- `themes/nord.json` dark variant reproduces the official Polar Night /
  Snow Storm / Frost / Aurora palette.
- Nord publishes no official light theme. The light variant here is a
  **revu contrast-adapted light companion**: Snow Storm tones used as the
  light base, Frost/Aurora hues deepened for contrast. It is a revu
  original derivative, not a Nord project artifact, and must not be read
  as an official or endorsed Nord theme.
- revu contrast adaptation: dark `error`/`warning`/`diffRemoved`/
  `diffContext`/`textMuted`, and light `success`/`info`/`diffAdded`, were
  nudged from their initial hex to clear the WCAG floors.

## One Dark / One Light
- Source: the One Dark / One Light syntax theme family, originally from
  Atom (https://github.com/atom/one-dark-syntax,
  https://github.com/atom/one-light-syntax), long since republished
  unchanged across many editors and terminal themes.
- License: MIT (Atom packages); copyright GitHub, Inc. and one-dark/
  one-light contributors.
- Official MIT license URLs:
  - One Dark: https://github.com/atom/one-dark-syntax/blob/9c96f4454362267ac45322063e193ccf9d2debb1/LICENSE.md
  - One Light: https://github.com/atom/one-light-syntax/blob/d84579027410c576086dfca14d934c4bd74b0438/LICENSE.md
- `themes/one-dark.json` dark variant reproduces the commonly published
  One Dark syntax palette; the light variant reproduces the commonly
  published One Light syntax palette (the same family's official sibling
  theme, not a revu invention).
- revu contrast adaptation: dark `error`/`diffRemoved`/`diffContext`/
  `textMuted`, and light `primary`/`accent`/`error`/`success`/
  `diffAdded`/`diffRemoved`/`diffContext`/`textMuted`, were nudged from
  their initial hex to clear the WCAG floors.

## Solarized
- Source: altercation/solarized, https://github.com/altercation/solarized,
  https://ethanschoonover.com/solarized/
- License: MIT, https://github.com/altercation/solarized/blob/master/LICENSE
- Copyright: Ethan Schoonover
- `themes/solarized.json` reproduces the official dark and light base-tone
  palettes. In Solarized's own design the accent colors (blue, cyan, red,
  yellow, green, violet) are identical hex across both variants; where this
  file's WCAG adaptation required a different lightness per variant, the
  dark and light values now diverge -- see the adaptation list below for
  exactly which ones.
- revu contrast adaptation: dark `primary`, `error`, `info`,
  `diffRemoved`, `diffContext`, `textMuted`, `backgroundElement`; and
  light `text`, `primary`, `accent`, `error`, `warning`, `success`,
  `info`, `diffAdded`, `diffRemoved`, `diffContext`, `textMuted`,
  `backgroundElement`; were nudged from source hex to clear the WCAG
  floors.

## GitHub Primer
- Source: primer/primitives, https://github.com/primer/primitives,
  https://primer.style/foundations/color/
- License: MIT, https://github.com/primer/primitives/blob/main/LICENSE
- Copyright: GitHub, Inc.
- `themes/github.json` reproduces the official Primer dark and light
  semantic color tokens (`canvas`, `fg`, `border`, `accent`, `done`,
  `danger`, `attention`, `success`, `cyan` scales).
- No revu contrast adaptation was needed for this theme: all values pass
  the WCAG floors as published.
