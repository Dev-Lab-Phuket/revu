import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  contrast,
  findingBackgroundSeparation,
  listThemes,
  loadTheme,
  resolveThemeVariant,
  themeCapability,
} from "../src/tui/theme.ts";

describe("TUI themes", () => {
  test("already-valid explicit indexed palettes are strict no-ops, not optimization targets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-valid-indexed-"));
    const mapping = {
      fg: "text",
      muted: "textMuted",
      border: "border",
      border_active: "borderActive",
      accent: "primary",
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
      selection_fg: "text",
    } as const;
    try {
      for (const capability of ["ansi256", "ansi16"] as const) {
        for (const [bg, surface, fg] of [
          [0, 4, 15],
          [15, 7, 0],
        ] as const) {
          const theme = {
            ...Object.fromEntries(Object.values(mapping).map((key) => [key, fg])),
            background: bg,
            backgroundElement: bg,
            diffHighlight: surface,
          };
          await Bun.write(join(dir, "valid.json"), JSON.stringify({ theme }));
          const options = { name: "valid", userDir: dir, capability, env: {} };
          const loaded = await loadTheme(options);
          expect(loaded.diagnostics.filter((item) => item.kind === "adjusted")).toEqual([]);
          for (const token of Object.keys(mapping) as (keyof typeof mapping)[])
            expect(loaded.colors[token]).toEqual({ kind: "ansi", index: fg });
          expect(loaded.colors.bg).toEqual({ kind: "ansi", index: bg });
          expect(loaded.colors.selection_bg).toEqual({ kind: "ansi", index: bg });
          expect(loaded.colors.finding_bg).toEqual({ kind: "ansi", index: surface });
          expect((await loadTheme({ ...options, strict: true })).colors).toEqual(loaded.colors);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("strict ANSI256 repair preserves duplicate explicit affected-background slots", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-background-ties-"));
    try {
      for (const slot of [0, 16, 15, 231]) {
        const dark = slot === 0 || slot === 16;
        const keys = [
          "text",
          "textMuted",
          "border",
          "borderActive",
          "primary",
          "error",
          "warning",
          "success",
          "info",
          "diffAdded",
          "diffRemoved",
          "diffContext",
          "accent",
        ];
        const theme = {
          ...Object.fromEntries(keys.map((key) => [key, dark ? 15 : 0])),
          background: dark ? 236 : 7,
          backgroundElement: dark ? 236 : 7,
          diffHighlight: slot,
        };
        await Bun.write(join(dir, "background.json"), JSON.stringify({ theme }));
        const loaded = await loadTheme({
          name: "background",
          userDir: dir,
          capability: "ansi256",
          strict: true,
          env: {},
        });
        expect(loaded.colors.finding_bg).toEqual({ kind: "ansi", index: slot });
        expect(loaded.diagnostics.filter((item) => item.kind === "adjusted")).toEqual([]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("strict ANSI256 repair preserves readable explicit duplicate foreground slots", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-indexed-ties-"));
    try {
      for (const slot of [15, 231, 0, 16]) {
        const dark = slot === 15 || slot === 231;
        const keys = [
          "text",
          "textMuted",
          "border",
          "borderActive",
          "primary",
          "error",
          "warning",
          "success",
          "info",
          "diffAdded",
          "diffRemoved",
          "diffContext",
          "accent",
        ];
        const theme = {
          ...Object.fromEntries(keys.map((key) => [key, slot])),
          background: dark ? 0 : 15,
          backgroundElement: dark ? 0 : 15,
          diffHighlight: dark ? 236 : 7,
        };
        await Bun.write(join(dir, "ties.json"), JSON.stringify({ theme }));
        const options = { name: "ties", userDir: dir, capability: "ansi256" as const, env: {} };
        const loaded = await loadTheme(options);
        expect(loaded.diagnostics.filter((item) => item.kind === "adjusted")).toEqual([]);
        for (const token of [
          "fg",
          "accent",
          "muted",
          "success",
          "warning",
          "info",
          "heading",
          "selection_fg",
        ] as const)
          expect(loaded.colors[token]).toEqual({ kind: "ansi", index: slot });
        expect((await loadTheme({ ...options, strict: true })).colors).toEqual(loaded.colors);
        // Equal distance never overrides readability: an explicit background-colour
        // foreground still requires repair and strict rejection.
        await Bun.write(
          join(dir, "ties.json"),
          JSON.stringify({ theme: { ...theme, primary: theme.background } }),
        );
        const repaired = await loadTheme(options);
        expect(repaired.colors.accent).not.toEqual({ kind: "ansi", index: theme.background });
        await expect(loadTheme({ ...options, strict: true })).rejects.toThrow("contrast adjustment required");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("strict indexed themes accept unchanged palettes and report actual changed tokens", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-indexed-diagnostics-"));
    const foregroundKeys = [
      "text",
      "textMuted",
      "border",
      "borderActive",
      "primary",
      "error",
      "warning",
      "success",
      "info",
      "diffAdded",
      "diffRemoved",
      "diffContext",
      "accent",
    ];
    try {
      for (const capability of ["ansi256", "ansi16"] as const) {
        for (const variant of ["light", "dark"] as const) {
          const theme = {
            ...Object.fromEntries(foregroundKeys.map((key) => [key, variant === "light" ? 0 : 15])),
            background: variant === "light" ? 15 : 0,
            backgroundElement: variant === "light" ? 15 : 0,
            diffHighlight: variant === "light" ? 7 : 4,
          };
          await Bun.write(join(dir, "stable.json"), JSON.stringify({ theme }));
          const options = { name: "stable", userDir: dir, capability, variant, env: {} };
          const initial = await loadTheme(options);
          expect(initial.colors.finding_bg.kind).toBe("ansi");
          if (initial.colors.finding_bg.kind !== "ansi") throw new Error("expected indexed surface");
          theme.diffHighlight = initial.colors.finding_bg.index;
          await Bun.write(join(dir, "stable.json"), JSON.stringify({ theme }));
          const loaded = await loadTheme(options);
          expect(loaded.diagnostics.filter((item) => item.kind === "adjusted")).toEqual([]);
          expect((await loadTheme({ ...options, strict: true })).colors).toEqual(loaded.colors);
          await Bun.write(
            join(dir, "changed.json"),
            JSON.stringify({ theme: { ...theme, diffHighlight: theme.background } }),
          );
          const changed = await loadTheme({ ...options, name: "changed" });
          expect(changed.colors.finding_bg).not.toEqual(loaded.colors.bg);
          expect(
            changed.diagnostics.some((item) => item.kind === "adjusted" && item.token === "finding_bg"),
          ).toBe(true);
          await expect(loadTheme({ ...options, name: "changed", strict: true })).rejects.toThrow(
            "contrast adjustment required",
          );
          // The background is already selected; only the unreadable foreground changes.
          await Bun.write(
            join(dir, "foreground.json"),
            JSON.stringify({ theme: { ...theme, primary: theme.background } }),
          );
          const foreground = await loadTheme({ ...options, name: "foreground" });
          expect(
            foreground.diagnostics.some((item) => item.kind === "adjusted" && item.token === "accent"),
          ).toBe(true);
          await expect(loadTheme({ ...options, name: "foreground", strict: true })).rejects.toThrow(
            "contrast adjustment required",
          );
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("all coloured variants have legal readable separated palettes in every capability", async () => {
    const { RGBA } = await import("@opentui/core");
    const nominal = (color: import("../src/tui/theme.ts").ThemeColor) => {
      if (color.kind !== "ansi") return color;
      const [r = 0, g = 0, b = 0] = RGBA.fromIndex(color.index).toInts();
      return { kind: "rgb" as const, r, g, b };
    };
    for (const name of (await listThemes()).filter((name) => name !== "monochrome")) {
      for (const variant of ["light", "dark"] as const) {
        for (const capability of ["truecolor", "ansi256", "ansi16"] as const) {
          const theme = await loadTheme({ name, variant, capability, env: {} });
          expect(
            findingBackgroundSeparation(theme.colors.bg, theme.colors.finding_bg),
          ).toBeGreaterThanOrEqual(0.05);
          for (const token of ["fg", "accent", "success", "warning", "info", "heading", "muted"] as const) {
            for (const bg of ["bg", "finding_bg"] as const)
              expect(
                contrast(nominal(theme.colors[token]), nominal(theme.colors[bg])),
              ).toBeGreaterThanOrEqual(token === "muted" ? 3 : 4.5);
          }
          if (capability !== "truecolor")
            for (const color of Object.values(theme.colors)) {
              expect(color.kind).toBe("ansi");
              if (color.kind === "ansi") expect(color.index).toBeLessThan(capability === "ansi16" ? 16 : 256);
            }
        }
      }
    }
  });
  test("every bundled coloured variant has perceptible affected-line separation without sacrificing contrast", async () => {
    for (const name of (await listThemes()).filter((name) => name !== "monochrome")) {
      for (const variant of ["light", "dark"] as const) {
        const theme = await loadTheme({ name, variant, capability: "truecolor", env: {} });
        expect(findingBackgroundSeparation(theme.colors.finding_bg, theme.colors.bg)).toBeGreaterThanOrEqual(
          0.05,
        );
        for (const token of ["fg", "accent", "success", "warning", "info", "heading", "muted"] as const) {
          expect(contrast(theme.colors[token], theme.colors.finding_bg)).toBeGreaterThanOrEqual(
            token === "muted" ? 3 : 4.5,
          );
        }
      }
    }
  });
  test("partial custom themes receive a visible readable finding surface", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-visible-custom-"));
    try {
      for (const variant of ["light", "dark"] as const) {
        await Bun.write(
          join(dir, "partial.json"),
          JSON.stringify({ theme: { background: variant === "light" ? "#ffffff" : "#282a36" } }),
        );
        const theme = await loadTheme({
          name: "partial",
          userDir: dir,
          variant,
          capability: "truecolor",
          env: {},
        });
        expect(findingBackgroundSeparation(theme.colors.finding_bg, theme.colors.bg)).toBeGreaterThanOrEqual(
          0.05,
        );
        for (const token of ["fg", "accent", "success", "warning", "info", "heading", "muted"] as const)
          expect(contrast(theme.colors[token], theme.colors.finding_bg)).toBeGreaterThanOrEqual(
            token === "muted" ? 3 : 4.5,
          );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("finding surface exits fail safe for default backgrounds and exhausted mixed searches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-surface-exits-"));
    try {
      for (const [name, theme] of [
        ["unknown", { background: "none", text: "#ffffff", diffHighlight: "#ffffff" }],
        ["exhausted", { background: "#000000", text: "#ffffff", primary: 1, diffHighlight: "#ffffff" }],
        ["unknownText", { background: "#000000", text: "none", diffHighlight: "#ffffff" }],
      ] as const) {
        await Bun.write(join(dir, `${name}.json`), JSON.stringify({ theme }));
        const loaded = await loadTheme({ name, userDir: dir, capability: "truecolor", env: {} });
        expect(loaded.colors.finding_bg).toEqual(loaded.colors.bg);
        expect(loaded.diagnostics.some((item) => item.token === "finding_bg")).toBe(true);
        if (name === "exhausted")
          await expect(
            loadTheme({ name, userDir: dir, capability: "truecolor", strict: true, env: {} }),
          ).rejects.toThrow("contrast adjustment required");
        if (name === "exhausted") expect(loaded.colors.accent).toEqual({ kind: "ansi", index: 1 });
      }
      await Bun.write(
        join(dir, "safe.json"),
        JSON.stringify({ theme: { background: "#000000", text: "#ffffff", diffHighlight: "#010101" } }),
      );
      const safe = await loadTheme({ name: "safe", userDir: dir, capability: "truecolor", env: {} });
      expect(findingBackgroundSeparation(safe.colors.bg, safe.colors.finding_bg)).toBeGreaterThanOrEqual(
        0.05,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("unsafe explicit and generated finding surfaces preserve readable syntax colours", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-finding-contrast-"));
    try {
      await Bun.write(
        join(dir, "unsafe.json"),
        JSON.stringify({ theme: { background: "#000000", text: "#ffffff", diffHighlight: "#ffffff" } }),
      );
      const explicit = await loadTheme({ name: "unsafe", userDir: dir, capability: "truecolor", env: {} });
      expect(explicit.colors.finding_bg).not.toEqual(explicit.colors.bg);
      expect(explicit.colors.finding_bg).not.toEqual({ kind: "rgb", r: 255, g: 255, b: 255 });
      for (const capability of ["ansi16", "ansi256"] as const) {
        const indexed = await loadTheme({ name: "unsafe", userDir: dir, capability, env: {} });
        expect(
          findingBackgroundSeparation(indexed.colors.bg, indexed.colors.finding_bg),
        ).toBeGreaterThanOrEqual(0.05);
        expect(indexed.colors.fg.kind).toBe("ansi");
        expect(indexed.diagnostics.some((item) => item.kind === "adjusted")).toBe(true);
      }
      expect(
        explicit.diagnostics.some((item) => item.token === "finding_bg" && item.kind === "adjusted"),
      ).toBe(true);
      await expect(
        loadTheme({ name: "unsafe", userDir: dir, capability: "truecolor", strict: true, env: {} }),
      ).rejects.toThrow("contrast adjustment required");
      for (const theme of [
        explicit,
        await loadTheme({ name: "solarized", variant: "dark", capability: "truecolor", env: {} }),
      ]) {
        for (const token of ["fg", "accent", "success", "warning", "info", "heading", "muted"] as const)
          expect(contrast(theme.colors[token], theme.colors.finding_bg)).toBeGreaterThanOrEqual(
            token === "muted" ? 3 : 4.5,
          );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("defaults auto to dark without terminal input", async () => {
    expect(resolveThemeVariant()).toBe("dark");
    expect((await loadTheme({ env: {} })).variant).toBe("dark");
  });
  test("detects terminal capability and NO_COLOR", async () => {
    expect(themeCapability({ COLORTERM: "truecolor" })).toBe("truecolor");
    expect(themeCapability({ TERM: "xterm-256color" })).toBe("ansi256");
    expect(themeCapability({})).toBe("ansi16");
    expect(themeCapability({ NO_COLOR: "", COLORTERM: "truecolor" })).toBe("monochrome");
    expect((await loadTheme({ name: "tokyonight", env: { NO_COLOR: "1" } })).name).toBe("monochrome");
  });
  test("monochrome and NO_COLOR keep every token at terminal defaults", async () => {
    for (const variant of ["light", "dark"] as const) {
      for (const theme of [
        await loadTheme({ name: "monochrome", variant, capability: "truecolor", env: {} }),
        await loadTheme({ name: "default", variant, capability: "truecolor", env: { NO_COLOR: "1" } }),
      ]) {
        expect(Object.values(theme.colors).every((color) => color.kind === "default")).toBe(true);
        expect(theme.colors.finding_bg).toEqual({ kind: "default" });
      }
    }
  });
  test("loads all bundled variants", async () => {
    for (const name of [
      "default",
      "tokyonight",
      "catppuccin",
      "gruvbox",
      "dracula",
      "nord",
      "one-dark",
      "solarized",
      "github",
      "monochrome",
    ]) {
      expect(
        Object.keys((await loadTheme({ name, variant: "dark", capability: "truecolor", env: {} })).colors),
      ).toHaveLength(21);
    }
  });
  test("rejects traversal", async () => {
    await expect(loadTheme({ name: "../bad", env: {} })).rejects.toThrow("invalid theme name");
  });
  test("monochrome reports only deduplicated unverifiable diagnostics", async () => {
    const theme = await loadTheme({ name: "monochrome", capability: "monochrome", env: {} });
    expect(theme.diagnostics.every((diagnostic) => diagnostic.kind === "unverifiable")).toBe(true);
    expect(new Set(theme.diagnostics.map((diagnostic) => diagnostic.token)).size).toBe(
      theme.diagnostics.length,
    );
  });
  test("all measurable bundled pairs meet their ratio", async () => {
    const pairs: readonly [string, string, number][] = [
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
    ];
    for (const name of [
      "default",
      "tokyonight",
      "catppuccin",
      "gruvbox",
      "dracula",
      "nord",
      "one-dark",
      "solarized",
      "github",
    ]) {
      for (const variant of ["dark", "light"] as const) {
        const theme = await loadTheme({ name, variant, capability: "truecolor", env: {} });
        expect(theme.diagnostics.filter((item) => item.token !== "finding_bg")).toEqual([]);
        for (const token of ["fg", "accent", "success", "warning", "info", "heading", "muted"] as const)
          expect(contrast(theme.colors[token], theme.colors.finding_bg)).toBeGreaterThanOrEqual(
            token === "muted" ? 3 : 4.5,
          );
        expect(Object.values(theme.colors).every((color) => color.kind === "rgb")).toBe(true);
        for (const [fg, bg, ratio] of pairs) {
          const a = theme.colors[fg as keyof typeof theme.colors];
          const b = theme.colors[bg as keyof typeof theme.colors];
          if (a.kind === "rgb" && b.kind === "rgb") {
            const lum = (c: typeof a) => {
              const f = (n: number) => {
                const v = n / 255;
                return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
              };
              return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
            };
            expect(
              (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05),
            ).toBeGreaterThanOrEqual(ratio);
          }
        }
      }
    }
    const signatures = new Set<string>();
    for (const name of [
      "default",
      "tokyonight",
      "catppuccin",
      "gruvbox",
      "dracula",
      "nord",
      "one-dark",
      "solarized",
      "github",
    ]) {
      const theme = await loadTheme({ name, capability: "truecolor", env: {} });
      signatures.add(JSON.stringify(theme.colors));
    }
    expect(signatures.size).toBe(9);
  });
  test("quantizes and freezes loaded themes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-theme-"));
    try {
      await Bun.write(
        join(dir, "probe.json"),
        JSON.stringify({ theme: { background: "#000000", text: "#ffffff", primary: "#5f5f5f" } }),
      );
      const theme = await loadTheme({ name: "probe", userDir: dir, capability: "ansi256", env: {} });
      expect(theme.colors.bg).toEqual({ kind: "ansi", index: 0 });
      expect(theme.colors.fg).toEqual({ kind: "ansi", index: 15 });
      expect(Object.isFrozen(theme)).toBe(true);
      expect(Object.isFrozen(theme.colors)).toBe(true);
      expect(Object.isFrozen(theme.colors.bg)).toBe(true);
      expect(Object.isFrozen(theme.diagnostics)).toBe(true);
      await expect(
        loadTheme({ name: "probe", userDir: dir, capability: "monochrome", env: {} }),
      ).resolves.toMatchObject({ capability: "monochrome" });
      await expect(
        loadTheme({ name: "probe", userDir: dir, capability: "ansi256", strict: true, env: {} }),
      ).rejects.toThrow("contrast adjustment required");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("lists themes deterministically and honors precedence", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-theme-"));
    const userDir = join(root, "user");
    const repoDir = join(root, "repo");
    try {
      await mkdir(join(repoDir, ".revu", "themes"), { recursive: true });
      await mkdir(userDir);
      await Bun.write(join(userDir, "alpha.json"), JSON.stringify({ theme: {} }));
      await Bun.write(join(userDir, "default.json"), JSON.stringify({ theme: { background: "#010203" } }));
      await Bun.write(
        join(repoDir, ".revu", "themes", "default.json"),
        JSON.stringify({ theme: { background: "#040506" } }),
      );
      const names = await listThemes({ userDir, repoDir });
      expect(names).toEqual([...new Set(names)].sort());
      expect(names).toContain("alpha");
      expect((await loadTheme({ userDir, repoDir, env: {} })).source).toBe("user");
      await rm(join(userDir, "default.json"));
      expect((await loadTheme({ userDir, repoDir, env: {} })).source).toBe("repo");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects winning invalid overrides and reachable invalid values", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-theme-"));
    try {
      await Bun.write(join(dir, "default.json"), "{");
      await expect(loadTheme({ userDir: dir, env: {} })).rejects.toThrow("invalid theme default");
      await Bun.write(join(dir, "default.json"), JSON.stringify({ theme: { background: "bogus" } }));
      await expect(loadTheme({ userDir: dir, env: {} })).rejects.toThrow("unknown theme reference");
      await Bun.write(join(dir, "default.json"), JSON.stringify({ theme: { background: 1.5 } }));
      await expect(loadTheme({ userDir: dir, env: {} })).rejects.toThrow("invalid ANSI color");
      await Bun.write(
        join(dir, "default.json"),
        JSON.stringify({ theme: { background: "#000000", unused: "bogus" } }),
      );
      expect((await loadTheme({ userDir: dir, capability: "truecolor", env: {} })).colors.bg).toMatchObject({
        r: 0,
        g: 0,
        b: 0,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("parses references, variants, none, ANSI, and rejects unsafe graphs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-theme-"));
    try {
      const write = (asset: unknown) => Bun.write(join(dir, "probe.json"), JSON.stringify(asset));
      await write({
        defs: { own: "#ffffff" },
        theme: { background: "#000000", text: "own", primary: { dark: 15, light: "none" } },
      });
      expect(
        (await loadTheme({ name: "probe", userDir: dir, variant: "dark", capability: "ansi256", env: {} }))
          .colors.accent,
      ).toEqual({ kind: "ansi", index: 15 });
      expect(
        (await loadTheme({ name: "probe", userDir: dir, variant: "light", env: {} })).colors.accent,
      ).toEqual({ kind: "default" });
      await write({ defs: { a: "b", b: "a" }, theme: { background: "a" } });
      await expect(loadTheme({ name: "probe", userDir: dir, env: {} })).rejects.toThrow("cycle");
      const defs = Object.fromEntries(
        Array.from({ length: 33 }, (_, i) => [`d${i}`, i === 32 ? "#000000" : `d${i + 1}`]),
      );
      await write({ defs, theme: { background: "d0" } });
      await expect(loadTheme({ name: "probe", userDir: dir, env: {} })).rejects.toThrow("depth");
      await write({ theme: { background: 256 } });
      await expect(loadTheme({ name: "probe", userDir: dir, env: {} })).rejects.toThrow("invalid ANSI color");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("repairs measurable contrast without bypassing it and freezes nested values", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-theme-"));
    try {
      await Bun.write(
        join(dir, "contrast.json"),
        JSON.stringify({ theme: { background: "#000000", text: "#111111", primary: "none" } }),
      );
      const theme = await loadTheme({ name: "contrast", userDir: dir, capability: "truecolor", env: {} });
      expect(theme.diagnostics.some((d) => d.token === "fg" && d.kind === "adjusted")).toBe(true);
      expect(theme.diagnostics.some((d) => d.token === "accent" && d.kind === "unverifiable")).toBe(true);
      expect(contrast(theme.colors.fg, theme.colors.bg)).toBeGreaterThanOrEqual(4.5);
      expect(Object.isFrozen(theme.diagnostics[0])).toBe(true);
      expect(() => {
        (theme.colors as Record<string, unknown>).bg = "bad";
      }).toThrow();
      await expect(
        loadTheme({ name: "contrast", userDir: dir, capability: "truecolor", strict: true, env: {} }),
      ).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("quantizes xterm palette and degrades ANSI16", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-theme-"));
    try {
      await Bun.write(
        join(dir, "quant.json"),
        JSON.stringify({
          theme: {
            background: "#000000",
            text: "#ffffff",
            backgroundElement: "#5f5f5f",
            primary: 15,
            success: 200,
          },
        }),
      );
      const ansi256 = await loadTheme({ name: "quant", userDir: dir, capability: "ansi256", env: {} });
      expect(ansi256.colors.bg).toEqual({ kind: "ansi", index: 0 });
      expect(ansi256.colors.fg).toEqual({ kind: "ansi", index: 15 });
      expect(ansi256.colors.selection_bg).toEqual({ kind: "ansi", index: 59 });
      expect(ansi256.colors.accent).toEqual({ kind: "ansi", index: 15 });
      const ansi16 = await loadTheme({
        name: "quant",
        userDir: dir,
        capability: "ansi16",
        env: {},
      });
      expect(ansi16.colors.success).toMatchObject({ kind: "ansi" });
      if (ansi16.colors.success.kind === "ansi") expect(ansi16.colors.success.index).toBeLessThan(16);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("repairs indexed contrast without inventing RGB colours", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-theme-"));
    try {
      await Bun.write(
        join(dir, "ansi.json"),
        JSON.stringify({ theme: { background: "#000000", text: "#111111", primary: 200 } }),
      );
      for (const capability of ["ansi256", "ansi16"] as const) {
        const theme = await loadTheme({ name: "ansi", userDir: dir, capability, env: {} });
        expect(theme.colors.fg.kind).toBe("ansi");
        expect(theme.diagnostics.some((d) => d.token === "fg" && d.kind === "adjusted")).toBe(true);
        if (theme.colors.fg.kind === "ansi")
          expect(theme.colors.fg.index).toBeLessThanOrEqual(capability === "ansi16" ? 15 : 255);
      }
      const truecolor = await loadTheme({ name: "ansi", userDir: dir, capability: "truecolor", env: {} });
      expect(truecolor.colors.accent).toEqual({ kind: "ansi", index: 200 });
      const ansi256 = await loadTheme({ name: "ansi", userDir: dir, capability: "ansi256", env: {} });
      expect(ansi256.colors.accent.kind).toBe("ansi");
      const monochrome = await loadTheme({ name: "ansi", userDir: dir, capability: "monochrome", env: {} });
      expect(Object.values(monochrome.colors).every((color) => color.kind === "default")).toBe(true);
      expect(monochrome.diagnostics.every((d) => d.kind === "unverifiable")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
