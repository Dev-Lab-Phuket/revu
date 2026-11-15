import { Database } from "bun:sqlite";
import { constants } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Config, defaultConfigPath } from "../config.ts";
import { expandPath } from "../path.ts";
import { type Theme, type ThemePicker, listThemes, loadTheme, themeCapability } from "../tui/theme.ts";

const themeName = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const themeLocks = new Map<string, Promise<void>>();
type Snapshot = Readonly<{
  exists: boolean;
  bytes: Buffer;
  mode?: number;
  dev?: number;
  ino?: number;
  size?: number;
  mtimeMs?: number;
}>;
type Line = { body: string; end: string };
export type TuiThemeLaunch = Readonly<{
  theme: Theme;
  picker: ThemePicker;
  configPath: string;
  repoDir: string;
}>;

export async function resolveTuiTheme(input: {
  config: Config;
  configPath?: string;
  repoDir: string;
  name?: string;
  strict?: boolean;
  env?: Record<string, string | undefined>;
}): Promise<TuiThemeLaunch> {
  const env = input.env ?? process.env;
  const configPath = input.configPath ?? defaultConfigPath(env);
  const userDir = join(dirname(configPath), "themes");
  const name =
    env.NO_COLOR === undefined
      ? (input.name ?? nonEmpty(env.REVU_THEME) ?? input.config.tui.theme ?? "default")
      : "monochrome";
  const options = {
    name,
    variant: input.config.tui.variant,
    capability: themeCapability(env),
    env,
    userDir,
    repoDir: input.repoDir,
    strict: input.strict ?? false,
  } as const;
  const preview = (candidate: string) => loadTheme({ ...options, name: candidate });
  return {
    theme: await preview(name),
    configPath,
    repoDir: input.repoDir,
    picker: Object.freeze({
      names: Object.freeze(await listThemes({ userDir, repoDir: input.repoDir })),
      preview,
      persist: async (candidate) => writeTuiTheme(configPath, candidate),
    }),
  };
}

export function emitTuiDiagnostics(theme: Theme, stderr: (line: string) => void = console.error): void {
  const diagnostics = [
    ...new Map(
      theme.diagnostics.map((entry) => [entry.kind === "unverifiable" ? entry.kind : entry.message, entry]),
    ).values(),
  ];
  const unverifiable = diagnostics.filter((entry) => entry.kind === "unverifiable").length;
  for (const entry of diagnostics.filter((entry) => entry.kind !== "unverifiable").slice(0, 8)) {
    stderr(`warning: ${entry.message}`);
  }
  if (unverifiable)
    stderr(`warning: ${unverifiable} theme contrast check${unverifiable === 1 ? "" : "s"} unverifiable`);
  if (diagnostics.length > 8)
    stderr(`warning: ${diagnostics.length - 8} additional theme diagnostics omitted`);
}
function nonEmpty(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

export async function writeTuiTheme(
  path: string,
  name: string,
  beforeCommit?: () => void | Promise<void>,
): Promise<void> {
  if (!themeName.test(name)) throw new Error("invalid theme name");
  const target = expandPath(path);
  await mkdir(dirname(target), { recursive: true });
  await withThemeLock(target, async () => {
    const before = await snapshot(target);
    const text = before.bytes.toString("utf8");
    const next = editTheme(text, name);
    const { parse } = await import("smol-toml");
    let parsedBefore: unknown;
    let parsedNext: unknown;
    try {
      parsedBefore = parse(normalizeTomlSeparators(text));
      parsedNext = parse(normalizeTomlSeparators(next));
    } catch {
      throw new Error("unsupported TOML theme layout");
    }
    if (!onlyThemeChanged(parsedBefore, parsedNext, name)) throw new Error("unsupported TOML theme layout");
    if (next === text) return;
    await beforeCommit?.();
    if (!sameSnapshot(before, await snapshot(target))) throw new Error("config changed; theme not written");
    await replaceAtomically(target, next, before.mode);
  });
}

async function withThemeLock<T>(target: string, action: () => Promise<T>): Promise<T> {
  const previous = themeLocks.get(target) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => gate);
  themeLocks.set(target, queued);
  await previous;
  let db: Database | undefined;
  let begun = false;
  try {
    db = new Database(`${target}.revu-theme.lock.sqlite`);
    db.exec("PRAGMA journal_mode = DELETE");
    db.exec("PRAGMA busy_timeout = 1000");
    db.exec("BEGIN IMMEDIATE");
    begun = true;
    const result = await action();
    db.exec("COMMIT");
    begun = false;
    return result;
  } catch (error) {
    if (begun)
      try {
        db?.exec("ROLLBACK");
      } catch {}
    throw error;
  } finally {
    try {
      db?.close();
    } catch {}
    release();
    if (themeLocks.get(target) === queued) themeLocks.delete(target);
  }
}

async function snapshot(path: string): Promise<Snapshot> {
  try {
    const file = await openNoFollow(path, constants.O_RDONLY);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new Error("config target must be a regular file");
      return {
        exists: true,
        bytes: Buffer.from(await file.readFile()),
        mode: stat.mode & 0o777,
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      };
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, bytes: Buffer.alloc(0) };
    throw error;
  }
}
async function openNoFollow(path: string, flags: number, mode?: number) {
  const noFollow = constants.O_NOFOLLOW;
  return open(path, typeof noFollow === "number" ? flags | noFollow : flags, mode);
}
function sameSnapshot(left: Snapshot, right: Snapshot): boolean {
  return (
    left.exists === right.exists &&
    (!left.exists ||
      (left.dev === right.dev &&
        left.ino === right.ino &&
        left.size === right.size &&
        left.mtimeMs === right.mtimeMs &&
        left.mode === right.mode &&
        left.bytes.equals(right.bytes)))
  );
}

async function replaceAtomically(target: string, text: string, mode: number | undefined): Promise<void> {
  const directory = dirname(target);
  const temp = join(directory, `.revu-theme-${crypto.randomUUID()}`);
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await openNoFollow(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode ?? 0o600);
    if (mode !== undefined) await file.chmod(mode);
    await file.writeFile(text);
    await file.sync();
    await file.close();
    file = undefined;
    // External writes after this check cannot be CAS-protected portably.
    await rename(temp, target);
    await syncDirectory(directory);
  } finally {
    await file?.close().catch(() => undefined);
    await unlink(temp).catch(() => undefined);
  }
}
async function syncDirectory(path: string): Promise<void> {
  try {
    const directory = await open(path, constants.O_RDONLY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch {}
}

function editTheme(text: string, name: string): string {
  if (!text) return `[tui]\ntheme = "${name}"\n`;
  const lines = splitLines(text);
  const sections = lines
    .map((line, index) => (/^\s*\[tui\]\s*(?:#.*)?$/.test(line.body) ? index : -1))
    .filter((index) => index >= 0);
  const dotted = lines
    .map((line, index) => (/^\s*tui\.theme\s*=/.test(line.body) ? index : -1))
    .filter((index) => index >= 0);
  if (
    sections.length > 1 ||
    dotted.length > 1 ||
    (sections.length && dotted.length) ||
    lines.some((line) => unsupportedLayout(line.body))
  )
    throw new Error("unsupported TOML theme layout");
  const section = sections[0];
  if (section !== undefined) return editSection(lines, section, name);
  const dottedTheme = dotted[0];
  if (dottedTheme !== undefined) return replaceValue(lines, dottedTheme, /^\s*tui\.theme\s*=\s*/, name);
  const newline = localNewline(lines, lines.length);
  const last = lines.at(-1);
  if (last !== undefined && last.end === "") last.end = newline;
  lines.push({ body: "[tui]", end: newline }, { body: `theme = "${name}"`, end: "" });
  return joinLines(lines);
}
function unsupportedLayout(line: string): boolean {
  return (
    /^\s*\[\[?\s*(?:["']tui["']|tui\.)/.test(line) ||
    /^\s*(?:["']tui(?:\.theme)?["']|tui)\s*=\s*\{/.test(line) ||
    /^\s*["']tui\.theme["']\s*=/.test(line) ||
    /^\s*(?:tui\.theme|theme)\s*=\s*(?:"""|''')/.test(line)
  );
}
function editSection(lines: Line[], section: number, name: string): string {
  let end = lines.length;
  for (let index = section + 1; index < lines.length; index++) {
    const line = lines[index];
    if (line === undefined) throw new Error("unsupported TOML theme layout");
    if (/^\s*\[/.test(line.body)) {
      end = index;
      break;
    }
  }
  const keys: number[] = [];
  for (let index = section + 1; index < end; index++) {
    const line = lines[index];
    if (line === undefined) throw new Error("unsupported TOML theme layout");
    if (/^\s*(?:theme|["']theme["'])\s*=/.test(line.body)) keys.push(index);
  }
  for (const key of keys) {
    const line = lines[key];
    if (line === undefined || /^\s*["']theme["']\s*=/.test(line.body)) {
      throw new Error("unsupported TOML theme layout");
    }
  }
  if (keys.length > 1) throw new Error("unsupported TOML theme layout");
  const key = keys[0];
  if (key !== undefined) return replaceValue(lines, key, /^\s*theme\s*=\s*/, name);
  const newline = localNewline(lines, section);
  const previous = lines[end - 1];
  if (previous !== undefined && previous.end === "") previous.end = newline;
  lines.splice(end, 0, { body: `theme = "${name}"`, end: end < lines.length ? newline : "" });
  return joinLines(lines);
}
function replaceValue(lines: Line[], index: number, prefix: RegExp, name: string): string {
  const line = lines[index];
  if (line === undefined) throw new Error("unsupported TOML theme layout");
  const match = line.body.match(new RegExp(`^(${prefix.source})("[^"\\\\]*")(\\s*(?:#.*)?)$`));
  if (!match) throw new Error("unsupported TOML theme layout");
  const property = match[1];
  const comment = match[3];
  if (property === undefined || comment === undefined) throw new Error("unsupported TOML theme layout");
  line.body = `${property}"${name}"${comment}`;
  return joinLines(lines);
}
function splitLines(text: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  while (start < text.length) {
    const match = /([^\r\n]*)(\r\n|\r|\n|$)/y;
    match.lastIndex = start;
    const part = match.exec(text);
    if (!part || part[0] === "") break;
    const body = part[1];
    const end = part[2];
    if (body === undefined || end === undefined) throw new Error("unsupported TOML theme layout");
    lines.push({ body, end });
    start += part[0].length;
  }
  return lines;
}
function localNewline(lines: readonly Line[], around: number): string {
  return lines[around]?.end || lines[around - 1]?.end || lines.find((line) => line.end)?.end || "\n";
}
function joinLines(lines: readonly Line[]): string {
  return lines.map((line) => line.body + line.end).join("");
}
// Normalize only the parser's view: the editor and atomic writer retain the original bytes.
// Bare CR inside strings must reach the parser unchanged so invalid values still fail closed.
function normalizeTomlSeparators(text: string): string {
  let quote = "";
  let multiline = false;
  let comment = false;
  let normalized = "";
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      normalized += char;
      if (quote === '"' && char === "\\" && index + 1 < text.length) {
        normalized += text[++index];
      } else if (char === quote) {
        if (!multiline) quote = "";
        else if (text.startsWith(quote.repeat(3), index)) {
          // A multiline closing delimiter may include one or two trailing quote characters.
          while (text[index + 1] === quote) normalized += text[++index];
          quote = "";
        }
      }
      continue;
    }
    if (char === "\r" || char === "\n") {
      comment = false;
      normalized += char === "\r" && text[index + 1] !== "\n" ? "\n" : char;
    } else {
      normalized += char;
      if (comment) continue;
      if (char === "#") comment = true;
      else if (char === '"' || char === "'") {
        quote = char;
        multiline = text.startsWith(char.repeat(3), index);
        if (multiline) {
          normalized += char.repeat(2);
          index += 2;
        }
      }
    }
  }
  return normalized;
}
function onlyThemeChanged(before: unknown, after: unknown, name: string): boolean {
  if (!isObject(before) || !isObject(after) || !isObject(after.tui) || after.tui.theme !== name) return false;
  const left = structuredClone(before) as Record<string, unknown>;
  const right = structuredClone(after) as Record<string, unknown>;
  if (!isObject(right.tui)) return false;
  const { theme: _leftTheme, ...leftTui } = isObject(left.tui) ? left.tui : {};
  const { theme: _rightTheme, ...rightTui } = right.tui;
  const { tui: _leftTui, ...leftRest } = left;
  const { tui: _rightTui, ...rightRest } = right;
  const normalizedLeft = Object.keys(leftTui).length ? { ...leftRest, tui: leftTui } : leftRest;
  const normalizedRight = Object.keys(rightTui).length ? { ...rightRest, tui: rightTui } : rightRest;
  return JSON.stringify(normalizedLeft) === JSON.stringify(normalizedRight);
}
function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
