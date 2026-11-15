import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import catppuccinAsset from "../../themes/catppuccin.json" with { type: "json" };
import defaultAsset from "../../themes/default.json" with { type: "json" };
import draculaAsset from "../../themes/dracula.json" with { type: "json" };
import githubAsset from "../../themes/github.json" with { type: "json" };
import gruvboxAsset from "../../themes/gruvbox.json" with { type: "json" };
import monochromeAsset from "../../themes/monochrome.json" with { type: "json" };
import nordAsset from "../../themes/nord.json" with { type: "json" };
import oneDarkAsset from "../../themes/one-dark.json" with { type: "json" };
import solarizedAsset from "../../themes/solarized.json" with { type: "json" };
import tokyonightAsset from "../../themes/tokyonight.json" with { type: "json" };

export type ThemeToken =
  | "bg"
  | "fg"
  | "muted"
  | "border"
  | "border_active"
  | "accent"
  | "selection_bg"
  | "selection_fg"
  | "finding_bg"
  | "critical"
  | "high"
  | "medium"
  | "low"
  | "success"
  | "warning"
  | "error"
  | "info"
  | "diff_add"
  | "diff_del"
  | "diff_ctx"
  | "heading";
export type ThemeColor =
  | { readonly kind: "rgb"; readonly r: number; readonly g: number; readonly b: number }
  | { readonly kind: "ansi"; readonly index: number }
  | { readonly kind: "default" };
type RgbColor = Extract<ThemeColor, { kind: "rgb" }>;
export type ThemeCapability = "truecolor" | "ansi256" | "ansi16" | "monochrome";
export type ThemeVariant = "dark" | "light";
export type ThemeSource = "bundled" | "user" | "repo" | "monochrome";
export type ThemeDiagnostic = {
  readonly kind: "warning" | "adjusted" | "unverifiable";
  readonly message: string;
  readonly token?: ThemeToken;
};
export type Theme = Readonly<{
  name: string;
  source: ThemeSource;
  variant: ThemeVariant;
  capability: ThemeCapability;
  colors: Readonly<Record<ThemeToken, ThemeColor>>;
  diagnostics: readonly ThemeDiagnostic[];
}>;
export type ThemePicker = Readonly<{
  names: readonly string[];
  preview(name: string): Promise<Theme>;
  persist(name: string): Promise<void>;
}>;
export type ThemeLoadOptions = Readonly<{
  name?: string;
  variant?: "auto" | ThemeVariant;
  capability?: ThemeCapability;
  env?: Record<string, string | undefined>;
  userDir?: string;
  repoDir?: string;
  strict?: boolean;
}>;

const tokens = [
  "bg",
  "fg",
  "muted",
  "border",
  "border_active",
  "accent",
  "selection_bg",
  "selection_fg",
  "finding_bg",
  "critical",
  "high",
  "medium",
  "low",
  "success",
  "warning",
  "error",
  "info",
  "diff_add",
  "diff_del",
  "diff_ctx",
  "heading",
] as const satisfies readonly ThemeToken[];
const mapping: Readonly<Record<ThemeToken, string>> = Object.freeze({
  bg: "background",
  fg: "text",
  muted: "textMuted",
  border: "border",
  border_active: "borderActive",
  accent: "primary",
  selection_bg: "backgroundElement",
  selection_fg: "text",
  finding_bg: "diffHighlight",
  critical: "error",
  high: "error",
  medium: "warning",
  low: "textMuted",
  success: "success",
  warning: "warning",
  error: "error",
  info: "info",
  diff_add: "diffAdded",
  diff_del: "diffRemoved",
  diff_ctx: "diffContext",
  heading: "accent",
});
const bundled: Readonly<Record<string, unknown>> = Object.freeze({
  default: defaultAsset,
  monochrome: monochromeAsset,
  tokyonight: tokyonightAsset,
  catppuccin: catppuccinAsset,
  gruvbox: gruvboxAsset,
  dracula: draculaAsset,
  nord: nordAsset,
  "one-dark": oneDarkAsset,
  solarized: solarizedAsset,
  github: githubAsset,
});
const namePattern = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const MAX_DEPTH = 32;

export function themeCapability(env: Record<string, string | undefined> = process.env): ThemeCapability {
  if (env.NO_COLOR !== undefined) return "monochrome";
  const color = env.COLORTERM?.toLowerCase();
  if (color === "truecolor" || color === "24bit") return "truecolor";
  return env.TERM?.toLowerCase().includes("256color") ? "ansi256" : "ansi16";
}
export function resolveThemeVariant(variant: "auto" | ThemeVariant = "auto"): ThemeVariant {
  return variant === "auto" ? "dark" : variant;
}

export async function loadTheme(options: ThemeLoadOptions = {}): Promise<Theme> {
  const env = options.env ?? process.env;
  if (env.NO_COLOR !== undefined)
    return resolveAsset(
      "monochrome",
      monochromeAsset,
      "monochrome",
      "dark",
      "monochrome",
      options.strict ?? false,
    );
  const name = options.name ?? "default";
  if (!namePattern.test(name)) throw new Error("invalid theme name");
  const variant = resolveThemeVariant(options.variant);
  const capability = options.capability ?? themeCapability(env);
  const found = await findAsset(name, options);
  return resolveAsset(name, found.asset, found.source, variant, capability, options.strict ?? false);
}

async function findAsset(
  name: string,
  options: ThemeLoadOptions,
): Promise<{ asset: unknown; source: ThemeSource }> {
  for (const [dir, source] of [
    [options.userDir, "user"],
    [options.repoDir && join(options.repoDir, ".revu", "themes"), "repo"],
  ] as const) {
    if (!dir) continue;
    try {
      return {
        asset: JSON.parse(await readFile(join(dir, `${name}.json`), "utf8")),
        source,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new Error(`invalid theme ${name}: ${String(error)}`);
    }
  }
  const asset = bundled[name];
  if (!asset) throw new Error(`theme not found: ${name}`);
  return { asset, source: "bundled" };
}

export async function listThemes(
  options: Pick<ThemeLoadOptions, "userDir" | "repoDir"> = {},
): Promise<string[]> {
  const names = new Set(Object.keys(bundled));
  for (const dir of [options.userDir, options.repoDir && join(options.repoDir, ".revu", "themes")]) {
    if (!dir) continue;
    try {
      for (const name of await readdir(dir))
        if (name.endsWith(".json") && namePattern.test(name.slice(0, -5))) names.add(name.slice(0, -5));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return [...names].sort();
}

function resolveAsset(
  name: string,
  asset: unknown,
  source: ThemeSource,
  variant: ThemeVariant,
  capability: ThemeCapability,
  strict: boolean,
): Theme {
  const fallback = resolveRaw(defaultAsset, variant);
  const raw = resolveRaw(asset, variant, fallback);
  const diagnostics: ThemeDiagnostic[] = [];
  const colors = {} as Record<ThemeToken, ThemeColor>;
  for (const token of tokens) colors[token] = quantize(raw[token], capability);
  repair(colors, diagnostics, capability, raw);
  if (strict && diagnostics.some((d) => d.kind === "adjusted"))
    throw new Error("theme contrast adjustment required");
  return freezeTheme(name, source, variant, capability, colors, diagnostics);
}
function resolveRaw(
  asset: unknown,
  variant: ThemeVariant,
  fallback?: Record<ThemeToken, ThemeColor>,
): Record<ThemeToken, ThemeColor> {
  if (!isObject(asset) || !isObject(asset.theme)) throw new Error("theme must contain theme object");
  const defs = isObject(asset.defs) ? asset.defs : {};
  const out = {} as Record<ThemeToken, ThemeColor>;
  for (const token of tokens) {
    const key = mapping[token];
    if (token === "finding_bg" && asset.theme[key] === undefined) {
      // Terminal-default surfaces must stay colourless, including bundled monochrome.
      const background = nominal(out.bg);
      if (!background) {
        out[token] = { kind: "default" };
        continue;
      }
      // Keep the reported range quieter than cursor selection, in either variant.
      const tint = variant === "light" ? rgb(255, 220, 0) : rgb(255, 200, 80);
      const amount = variant === "light" ? 0.18 : 0.12;
      out[token] = rgb(
        Math.round(background.r + (tint.r - background.r) * amount),
        Math.round(background.g + (tint.g - background.g) * amount),
        Math.round(background.b + (tint.b - background.b) * amount),
      );
      continue;
    }
    try {
      out[token] = parseValue(asset.theme[key], defs, variant, []);
    } catch (error) {
      if (!fallback || asset.theme[key] !== undefined) throw error;
      out[token] = fallback[token];
    }
    if (asset.theme[key] === undefined && fallback) out[token] = fallback[token];
  }
  return out;
}
function parseValue(
  value: unknown,
  defs: Record<string, unknown>,
  variant: ThemeVariant,
  seen: string[],
): ThemeColor {
  if (seen.length >= MAX_DEPTH) throw new Error("theme reference depth exceeded");
  if (isObject(value)) {
    if (!Object.hasOwn(value, variant)) throw new Error(`theme variant missing ${variant}`);
    return parseValue(value[variant], defs, variant, seen);
  }
  if (value === "none") return { kind: "default" };
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0 || value > 255) throw new Error("invalid ANSI color");
    return { kind: "ansi", index: value };
  }
  if (typeof value !== "string") throw new Error("invalid theme color");
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex?.[1]) {
    const rgb = hex[1];
    return {
      kind: "rgb",
      r: Number.parseInt(rgb.slice(0, 2), 16),
      g: Number.parseInt(rgb.slice(2, 4), 16),
      b: Number.parseInt(rgb.slice(4, 6), 16),
    };
  }
  if (!Object.hasOwn(defs, value)) throw new Error(`unknown theme reference: ${value}`);
  if (seen.includes(value)) throw new Error("theme reference cycle");
  return parseValue(defs[value], defs, variant, [...seen, value]);
}
const ansiPalette: readonly [number, number, number][] = [
  [0, 0, 0],
  [128, 0, 0],
  [0, 128, 0],
  [128, 128, 0],
  [0, 0, 128],
  [128, 0, 128],
  [0, 128, 128],
  [192, 192, 192],
  [128, 128, 128],
  [255, 0, 0],
  [0, 255, 0],
  [255, 255, 0],
  [0, 0, 255],
  [255, 0, 255],
  [0, 255, 255],
  [255, 255, 255],
];
const cubeLevels = [0, 95, 135, 175, 215, 255] as const;

function rgb(r: number, g: number, b: number): RgbColor {
  return { kind: "rgb", r, g, b };
}
function ansiRgb(index: number): RgbColor {
  if (index < 16) {
    const color = ansiPalette[index];
    if (!color) throw new Error("invalid ANSI color");
    return rgb(...color);
  }
  if (index < 232) {
    const value = index - 16;
    const r = cubeLevels[Math.floor(value / 36)] ?? 0;
    const g = cubeLevels[Math.floor((value % 36) / 6)] ?? 0;
    const b = cubeLevels[value % 6] ?? 0;
    return rgb(r, g, b);
  }
  const gray = 8 + 10 * (index - 232);
  return rgb(gray, gray, gray);
}
function nominal(color: ThemeColor | undefined): RgbColor | undefined {
  if (!color || color.kind === "default") return undefined;
  return color.kind === "ansi" ? ansiRgb(color.index) : color;
}
function distance(a: ThemeColor, b: ThemeColor): number {
  const left = nominal(a);
  const right = nominal(b);
  if (!left || !right) return Number.POSITIVE_INFINITY;
  return (left.r - right.r) ** 2 + (left.g - right.g) ** 2 + (left.b - right.b) ** 2;
}
function palette256(): ThemeColor[] {
  const colors = ansiPalette.map(([r, g, b]) => rgb(r, g, b));
  for (const r of cubeLevels)
    for (const g of cubeLevels) for (const b of cubeLevels) colors.push(rgb(r, g, b));
  for (let i = 0; i < 24; i++) colors.push(rgb(8 + 10 * i, 8 + 10 * i, 8 + 10 * i));
  return colors;
}
const ansi256Palette = palette256();
function nearest(color: ThemeColor, palette: readonly ThemeColor[]): number {
  let best = 0;
  let score = Number.POSITIVE_INFINITY;
  for (const [index, candidate] of palette.entries()) {
    const next = distance(color, candidate);
    if (next < score) {
      score = next;
      best = index;
    }
  }
  return best;
}
function quantize(color: ThemeColor, capability: ThemeCapability): ThemeColor {
  if (capability === "monochrome") return { kind: "default" };
  if (capability === "truecolor" || (capability === "ansi256" && color.kind === "ansi")) return color;
  const value = nominal(color);
  if (!value) return color;
  if (capability === "ansi256") return { kind: "ansi", index: nearest(value, ansi256Palette) };
  return {
    kind: "ansi",
    index: nearest(
      value,
      ansiPalette.map(([r, g, b]) => rgb(r, g, b)),
    ),
  };
}
const pairs = [
  ["fg", "bg", 4.5],
  ["accent", "bg", 4.5],
  ["critical", "bg", 4.5],
  ["high", "bg", 4.5],
  ["medium", "bg", 4.5],
  ["success", "bg", 4.5],
  ["warning", "bg", 4.5],
  ["error", "bg", 4.5],
  ["info", "bg", 4.5],
  ["diff_add", "bg", 4.5],
  ["diff_del", "bg", 4.5],
  ["diff_ctx", "bg", 4.5],
  ["heading", "bg", 4.5],
  ["muted", "bg", 3],
  ["low", "bg", 3],
  ["border", "bg", 3],
  ["border_active", "bg", 3],
  ["selection_fg", "selection_bg", 4.5],
] as const satisfies readonly [ThemeToken, ThemeToken, number][];
function repair(
  colors: Record<ThemeToken, ThemeColor>,
  diagnostics: ThemeDiagnostic[],
  capability: ThemeCapability,
  source: Record<ThemeToken, ThemeColor>,
): void {
  const indexed = capability === "ansi256" || capability === "ansi16";
  const palette = capability === "ansi16" ? ansiPalette.map(([r, g, b]) => rgb(r, g, b)) : ansi256Palette;
  const closest = (
    token: ThemeToken,
    backgrounds: readonly ThemeColor[],
    ratio: number,
  ): ThemeColor | undefined => {
    const original = nominal(source[token]);
    if (!original || backgrounds.some((bg) => !nominal(bg))) return undefined;
    let best: ThemeColor | undefined;
    let score = Number.POSITIVE_INFINITY;
    // Explicit slots can share nominal RGB but differ in a customised terminal.
    // Seed the current/source preference so ascending palette order cannot replace
    // a readable slot with an equally close duplicate (for example 231 -> 15).
    for (const preferred of [colors[token], source[token]]) {
      if (preferred.kind !== "ansi" || preferred.index >= palette.length) continue;
      const color = palette[preferred.index];
      if (!color || !backgrounds.every((bg) => contrast(color, nominal(bg) as RgbColor) >= ratio)) continue;
      const distance = findingBackgroundSeparation(original, color);
      if (distance >= score) continue;
      best = preferred;
      score = distance;
    }
    for (let index = 0; index < palette.length; index++) {
      const color = palette[index];
      if (!color || !backgrounds.every((bg) => contrast(color, nominal(bg) as RgbColor) >= ratio)) continue;
      const distance = findingBackgroundSeparation(original, color);
      if (distance >= score) continue;
      score = distance;
      best = { kind: "ansi", index };
    }
    return best;
  };
  for (const [token, background, ratio] of pairs) {
    const fg = colors[token];
    const bg = colors[background];
    if (indexed && nominal(fg) && nominal(bg)) {
      if (contrast(nominal(fg) as RgbColor, nominal(bg) as RgbColor) >= ratio) continue;
      const adjusted = closest(token, [bg], ratio);
      if (adjusted && JSON.stringify(adjusted) !== JSON.stringify(fg)) {
        colors[token] = adjusted;
        diagnostic(diagnostics, "adjusted", token, `theme ${token} requantized for contrast`);
      }
      continue;
    }
    if (fg.kind !== "rgb" || bg.kind !== "rgb") {
      diagnostic(diagnostics, "unverifiable", token, `theme ${token} contrast unverifiable`);
      continue;
    }
    if (contrast(fg, bg) >= ratio) continue;
    const repaired = endpoint(bg);
    if (contrast(repaired, bg) < ratio) throw new Error(`theme ${token} cannot meet contrast`);
    colors[token] = repaired;
    diagnostic(diagnostics, "adjusted", token, `theme ${token} adjusted for contrast`);
  }
  const surface = nominal(colors.finding_bg);
  const ordinary = nominal(colors.bg);
  const readable = (background: ThemeColor) =>
    (["fg", "accent", "success", "warning", "info", "heading", "muted"] as const).every((token) => {
      const foreground = nominal(colors[token]);
      return !!foreground && contrast(foreground, background) >= (token === "muted" ? 3 : 4.5);
    });
  if (!surface || !ordinary || excerptTokens.some((token) => !nominal(colors[token]))) {
    colors.finding_bg = colors.bg;
    diagnostic(diagnostics, "unverifiable", "finding_bg", "unknown excerpt colours; using range cue");
    return;
  }
  // Repair is not an opportunity to optimize an already-readable explicit palette.
  // The ordinary foreground pairs above have already been checked independently.
  if (
    indexed &&
    readable(ordinary) &&
    readable(surface) &&
    findingBackgroundSeparation(surface, ordinary) >= 0.05
  )
    return;
  if (indexed) {
    let best: { background: ThemeColor; foregrounds: ThemeColor[] } | undefined;
    let score = Number.POSITIVE_INFINITY;
    for (let index = 0; index < palette.length; index++) {
      const background: ThemeColor = { kind: "ansi", index };
      if (findingBackgroundSeparation(background, ordinary) < 0.05) continue;
      const foregrounds = excerptTokens.map((token) =>
        closest(token, [colors.bg, background], token === "muted" ? 3 : 4.5),
      );
      if (foregrounds.some((color) => !color)) continue;
      const next =
        surfaceScore(nominal(background) as RgbColor, ordinary, surface) +
        foregrounds.reduce(
          (sum, color, i) =>
            sum + findingBackgroundSeparation(color as ThemeColor, source[excerptTokens[i] as ThemeToken]),
          0,
        ) /
          excerptTokens.length;
      const current = colors.finding_bg;
      const preservesCurrent = current.kind === "ansi" && current.index === index;
      if (next > score || (next === score && !preservesCurrent)) continue;
      score = next;
      best = { background, foregrounds: foregrounds as ThemeColor[] };
    }
    const background = best?.background ?? colors.bg;
    if (JSON.stringify(background) !== JSON.stringify(colors.finding_bg)) {
      colors.finding_bg = background;
      diagnostic(
        diagnostics,
        "adjusted",
        "finding_bg",
        best
          ? "indexed excerpt background repaired for visibility and contrast"
          : "indexed palette cannot provide readable separation; using range cue",
      );
    } else if (!best) {
      diagnostic(
        diagnostics,
        "warning",
        "finding_bg",
        "indexed palette cannot provide readable separation; using range cue",
      );
    }
    if (best)
      excerptTokens.forEach((token, i) => {
        const foreground = best.foregrounds[i] as ThemeColor;
        if (JSON.stringify(foreground) === JSON.stringify(colors[token])) return;
        colors[token] = foreground;
        diagnostic(diagnostics, "adjusted", token, `theme ${token} requantized for excerpt contrast`);
      });
    return;
  }
  if (readable(surface) && findingBackgroundSeparation(surface, ordinary) >= 0.05) return;
  // Search beyond the segment back to the ordinary surface: near-threshold
  // comments can forbid any lighter dark-mode tint. Preserve all foregrounds.
  // OKLab distance 0.05 is our visible surface floor, not a WCAG AA criterion.
  let best: RgbColor | undefined;
  let score = Number.POSITIVE_INFINITY;
  for (let r = 0; r <= 255; r += 17) {
    for (let g = 0; g <= 255; g += 17) {
      for (let b = 0; b <= 255; b += 17) {
        const candidate = rgb(r, g, b);
        if (!readable(candidate) || findingBackgroundSeparation(candidate, ordinary) < 0.05) continue;
        const next = surfaceScore(candidate, ordinary, surface);
        if (next >= score) continue;
        best = candidate;
        score = next;
      }
    }
  }
  colors.finding_bg = best ?? colors.bg;
  diagnostic(
    diagnostics,
    "adjusted",
    "finding_bg",
    best
      ? "theme finding_bg adjusted for visible excerpt contrast"
      : "theme finding_bg: no visibly distinct readable surface found; using non-color range cue",
  );
}

const excerptTokens = ["fg", "accent", "success", "warning", "info", "heading", "muted"] as const;

// Keep light emphasis on the yellow/amber side, not lime; dark surfaces favour
// the original theme chroma over unrelated saturated red/brown candidates.
function surfaceScore(candidate: RgbColor, ordinary: RgbColor, intended: RgbColor): number {
  const [lightness, a, b] = oklab(ordinary);
  const [, ca = 0, cb = 0] = oklab(candidate);
  const light = (lightness ?? 0) > 0.6;
  return (
    findingBackgroundSeparation(candidate, intended) +
    (light ? Math.max(0, -ca) * 3 + Math.max(0, -cb) * 3 : Math.hypot(ca - (a ?? 0), cb - (b ?? 0)) * 2)
  );
}

/** Euclidean OKLab distance; undefined terminal colours have no measurable distance. */
export function findingBackgroundSeparation(a: ThemeColor, b: ThemeColor): number {
  const left = nominal(a);
  const right = nominal(b);
  if (!left || !right) return 0;
  const reference = oklab(right);
  return Math.hypot(...oklab(left).map((value, i) => value - (reference[i] ?? 0)));
}
function oklab(color: RgbColor): readonly number[] {
  const linear = (n: number) => {
    const value = n / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const r = linear(color.r);
  const g = linear(color.g);
  const b = linear(color.b);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}
function endpoint(background: ThemeColor): ThemeColor {
  const black = rgb(0, 0, 0);
  const white = rgb(255, 255, 255);
  return contrast(black, background) >= contrast(white, background) ? black : white;
}
function diagnostic(
  diagnostics: ThemeDiagnostic[],
  kind: ThemeDiagnostic["kind"],
  token: ThemeToken,
  message: string,
): void {
  if (!diagnostics.some((entry) => entry.kind === kind && entry.token === token))
    diagnostics.push({ kind, token, message });
}
function luminance(color: ThemeColor): number {
  if (color.kind !== "rgb") return 0;
  const channel = (n: number) => {
    const normalized = n / 255;
    return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
}
export function contrast(a: ThemeColor, b: ThemeColor): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
function freezeTheme(
  name: string,
  source: ThemeSource,
  variant: ThemeVariant,
  capability: ThemeCapability,
  colors: Record<ThemeToken, ThemeColor>,
  diagnostics: ThemeDiagnostic[],
): Theme {
  for (const token of tokens) Object.freeze(colors[token]);
  for (const entry of diagnostics) Object.freeze(entry);
  return Object.freeze({
    name,
    source,
    variant,
    capability,
    colors: Object.freeze(colors),
    diagnostics: Object.freeze(diagnostics),
  });
}
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
