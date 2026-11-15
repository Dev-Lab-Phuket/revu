import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { getTreeSitterClient } from "@opentui/core";
import catalog from "./parser-catalog.json";
import { parserExclusions } from "./parsers.ts";

interface Asset {
  path: string;
  size: number;
  integrity: string;
}
const assets = catalog.assets as Record<string, { wasm: Asset; highlights: Asset }>;
export const inheritedQueries: Readonly<Record<string, readonly string[]>> = {
  angular: ["html"],
  arduino: ["cpp"],
  cpp: ["c"],
  cuda: ["cpp"],
  glsl: ["c"],
  objc: ["c"],
  razor: ["c_sharp"],
  templ: ["go"],
  terraform: ["hcl"],
};
export function queryClosure(language: string, seen = new Set<string>()): string[] {
  if (!assets[language] || seen.has(language) || seen.size >= 8) throw new Error("Invalid parser dependency");
  const next = new Set(seen).add(language);
  return [
    ...new Set([
      ...(inheritedQueries[language] ?? []).flatMap((parent) => queryClosure(parent, next)),
      language,
    ]),
  ];
}
export function parserCachePath(): string {
  const xdg = process.env.XDG_CACHE_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".cache"), "revu", "parsers", catalog.version);
}
function valid(bytes: Uint8Array, asset: Asset): boolean {
  return (
    bytes.byteLength === asset.size &&
    `sha256-${createHash("sha256").update(bytes).digest("base64")}` === asset.integrity
  );
}

async function safeDirectory(directory: string): Promise<void> {
  const chain: string[] = [];
  for (let current = resolve(directory); ; current = dirname(current)) {
    chain.unshift(current);
    if (dirname(current) === current) break;
  }
  for (const current of chain) {
    try {
      await mkdir(current, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      // macOS owns /var as a conventional alias for /private/var.
      if (process.platform !== "darwin" || current !== "/var") throw new Error("Unsafe cache ancestor");
    }
  }
  const info = await lstat(directory);
  if ((info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid()))
    throw new Error("Unsafe cache permissions");
}
async function verifiedFile(file: string, asset: Asset): Promise<boolean> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size !== asset.size || (before.mode & 0o022) !== 0) return false;
    const bytes = Buffer.alloc(asset.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const part = await handle.read(bytes, length, bytes.length - length, length);
      if (!part.bytesRead) break;
      length += part.bytesRead;
    }
    const after = await handle.stat();
    const leaf = await lstat(file);
    return (
      before.ino === leaf.ino &&
      before.dev === leaf.dev &&
      before.mtimeMs === after.mtimeMs &&
      valid(bytes.subarray(0, length), asset)
    );
  } finally {
    await handle.close();
  }
}
export class ParserCache {
  private readonly jobs = new Map<string, Promise<boolean>>();
  private readonly ready = new Set<string>();
  private readonly assetJobs = new Map<string, Promise<string>>();
  private stopped = false;
  private readonly controllers = new Set<AbortController>();

  dispose(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }

  private assertActive(): void {
    if (this.stopped) throw new Error("Parser cache disposed");
  }
  constructor(
    private readonly options: {
      downloads?: boolean;
      directory?: string;
      fetch?: typeof fetch;
      register?: (parser: { filetype: string; wasm: string; queries: { highlights: string[] } }) => void;
      timeoutMs?: number;
    } = {},
  ) {}
  isReady(language: string): boolean {
    return this.ready.has(language);
  }
  ensure(language: string): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    const existing = this.jobs.get(language);
    if (existing) return existing;
    // Retain failed jobs for this session: repeated renders cannot create request storms.
    const job = this.load(language).catch(() => false);
    this.jobs.set(language, job);
    return job;
  }
  private asset(asset: Asset): Promise<string> {
    this.assertActive();
    const existing = this.assetJobs.get(asset.integrity);
    if (existing) return existing;
    const job = this.loadAsset(asset);
    this.assetJobs.set(asset.integrity, job);
    return job;
  }
  private async loadAsset(asset: Asset): Promise<string> {
    if (
      !/^\/out\/[a-z_]+\/(highlights\.scm|tree-sitter-[a-z_]+\.wasm)$/.test(asset.path) ||
      asset.size > 16 * 1024 * 1024
    )
      throw new Error("Invalid catalog asset");
    const directory = this.options.directory ?? parserCachePath();
    await safeDirectory(directory);
    const file = join(
      directory,
      asset.integrity.slice(7).replaceAll("/", "_").replaceAll("+", "-") +
        (asset.path.endsWith(".wasm") ? ".wasm" : ".scm"),
    );
    try {
      if (await verifiedFile(file, asset)) return file;
    } catch {}
    if (this.options.downloads === false) throw new Error("Parser downloads disabled");
    this.assertActive();
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 5000);
    let bytes: Uint8Array;
    try {
      const response = await (this.options.fetch ?? fetch)(
        `https://unpkg.com/tree-sitter-wasm@${catalog.version}${asset.path}`,
        { redirect: "error", signal: controller.signal },
      );
      if (!response.ok || !response.body) throw new Error("Parser unavailable");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > asset.size) throw new Error("Parser response too large");
          chunks.push(part.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      bytes = Buffer.concat(chunks);
      if (!valid(bytes, asset)) throw new Error("Parser integrity mismatch");
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
    this.assertActive();
    const temporary = `${file}.${randomUUID()}`;
    try {
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
      this.assertActive();
      await rename(temporary, file);
    } finally {
      await unlink(temporary).catch(() => {});
    }
    return file;
  }
  private async load(language: string): Promise<boolean> {
    if (parserExclusions[language]) return false;
    const entry = assets[language];
    if (!entry) return false;
    const wasm = await this.asset(entry.wasm);
    const highlights: string[] = [];
    for (const parent of queryClosure(language)) {
      const query = assets[parent]?.highlights;
      if (!query) return false;
      highlights.push(await this.asset(query));
    }
    const parser = { filetype: language, wasm, queries: { highlights } };
    if (!(await verifiedFile(wasm, entry.wasm))) return false;
    for (const [index, parent] of queryClosure(language).entries()) {
      const asset = assets[parent]?.highlights;
      const file = highlights[index];
      if (!asset || !file || !(await verifiedFile(file, asset))) return false;
    }
    this.assertActive();
    (this.options.register ?? ((value) => getTreeSitterClient().addFiletypeParser(value)))(parser);
    this.ready.add(language);
    return true;
  }
}
