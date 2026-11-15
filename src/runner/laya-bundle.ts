import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export const LAYA_FILES = [
  "laya.onnx",
  "laya.onnx.data",
  "laya_config.json",
  "tokenizer/tokenizer.json",
  "tokenizer/tokenizer_config.json",
] as const;

export type LayaBundle = { model_id: string; max_len: number; dir: string };
export type LayaProvenance = {
  exporter_commit: string;
  revision: string;
  source_dir?: string;
};
export type LayaSmoke = (bundle: LayaBundle) => Promise<void>;

type FileEntry = { size: number; sha256: string };
type Manifest = {
  version: 1;
  model_id: string;
  source: LayaProvenance;
  max_len: number;
  head_max_len?: number;
  files: Record<string, FileEntry>;
};
type LayaConfig = { max_len: number; head_max_len?: number };

const HASH = /^[a-f0-9]{64}$/;
const REVISION = /^[a-f0-9]{7,64}$/;

export function deriveLayaModelId(hashes: readonly string[]): string {
  return `laya-onnx:typed-decisions@${createHash("sha256").update(hashes.join("\n")).digest("hex").slice(0, 12)}`;
}

export async function verifyLayaBundle(dir: string): Promise<LayaBundle | null> {
  try {
    const root = await realpath(dir);
    const manifest = JSON.parse(await readFile(join(root, "revu-model.json"), "utf8")) as unknown;
    if (!isManifest(manifest)) return null;

    const config = await readConfig(await artifactPath(root, "laya_config.json"));
    if (!config || config.max_len !== manifest.max_len || config.head_max_len !== manifest.head_max_len)
      return null;

    const hashes: string[] = [];
    for (const file of LAYA_FILES) {
      const entry = manifest.files[file];
      if (!entry || !(await isSizedArtifact(root, file, entry.size))) return null;
      hashes.push(entry.sha256);
    }
    if (manifest.model_id !== deriveLayaModelId(hashes)) return null;
    return { model_id: manifest.model_id, max_len: manifest.max_len, dir };
  } catch {
    return null;
  }
}

export async function setupLayaBundle(
  sourceDir: string,
  destinationDir: string,
  provenance: LayaProvenance,
  smoke: LayaSmoke,
): Promise<LayaBundle> {
  const sourceRoot = await realpath(sourceDir);
  const destination = resolve(destinationDir);
  await requireAbsent(destination);
  if (!isProvenance(provenance)) throw new Error("invalid Laya provenance");

  const parent = dirname(destination);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(parent, `.${relative(parent, destination)}-`));
  try {
    const tempRoot = await realpath(temp);
    const files: Record<string, FileEntry> = {};
    for (const file of LAYA_FILES) {
      const source = await artifactPath(sourceRoot, file);
      const destinationFile = await artifactPathForWrite(tempRoot, file);
      await mkdir(dirname(destinationFile), { recursive: true });
      await copyFile(source, destinationFile);
      files[file] = await fileEntry(destinationFile);
    }

    const config = await readConfig(await artifactPath(tempRoot, "laya_config.json"));
    if (!config) throw new Error("invalid laya_config.json");
    const hashes = LAYA_FILES.map((file) => {
      const entry = files[file];
      if (!entry) throw new Error(`missing copied Laya artifact: ${file}`);
      return entry.sha256;
    });
    const manifest: Manifest = {
      version: 1,
      model_id: deriveLayaModelId(hashes),
      source: {
        exporter_commit: provenance.exporter_commit,
        revision: provenance.revision,
        ...(provenance.source_dir ? { source_dir: provenance.source_dir } : {}),
      },
      max_len: config.max_len,
      ...(config.head_max_len === undefined ? {} : { head_max_len: config.head_max_len }),
      files,
    };
    await writeFile(join(tempRoot, "revu-model.json"), `${JSON.stringify(manifest, null, 2)}\n`);

    const bundle = await verifyLayaBundle(tempRoot);
    if (!bundle) throw new Error("copied Laya bundle failed verification");
    await smoke(bundle);
    await requireAbsent(destination);
    await rename(tempRoot, destination);
    return { ...bundle, dir: destination };
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
}

function isManifest(value: unknown): value is Manifest {
  if (!isRecord(value) || value.version !== 1 || !isModelId(value.model_id) || !isProvenance(value.source))
    return false;
  if (!hasValidConfig(value) || !isRecord(value.files)) return false;
  const manifest = value as Manifest;
  const keys = Object.keys(manifest.files);
  if (
    keys.length !== LAYA_FILES.length ||
    keys.some((key) => !LAYA_FILES.includes(key as (typeof LAYA_FILES)[number]))
  )
    return false;
  const hashes: string[] = [];
  for (const file of LAYA_FILES) {
    const entry = manifest.files[file];
    if (!isFileEntry(entry)) return false;
    hashes.push(entry.sha256);
  }
  return manifest.model_id === deriveLayaModelId(hashes);
}

function isConfig(value: unknown): value is LayaConfig {
  return isRecord(value) && hasValidConfig(value);
}

function hasValidConfig(value: Record<string, unknown>): boolean {
  const { max_len, head_max_len } = value;
  return (
    Number.isInteger(max_len) &&
    typeof max_len === "number" &&
    max_len >= 1024 &&
    (head_max_len === undefined ||
      (Number.isInteger(head_max_len) && typeof head_max_len === "number" && head_max_len > 0))
  );
}

function isProvenance(value: unknown): value is LayaProvenance {
  if (!isRecord(value) || typeof value.exporter_commit !== "string" || typeof value.revision !== "string")
    return false;
  if (!REVISION.test(value.exporter_commit) || !REVISION.test(value.revision)) return false;
  const keys = Object.keys(value);
  return (
    keys.every((key) => key === "exporter_commit" || key === "revision" || key === "source_dir") &&
    (value.source_dir === undefined || (typeof value.source_dir === "string" && value.source_dir.length > 0))
  );
}

function isFileEntry(value: unknown): value is FileEntry {
  if (!isRecord(value) || Object.keys(value).length !== 2) return false;
  const { size, sha256 } = value;
  return (
    Number.isSafeInteger(size) &&
    typeof size === "number" &&
    size > 0 &&
    typeof sha256 === "string" &&
    HASH.test(sha256)
  );
}

function isModelId(value: unknown): value is string {
  return typeof value === "string" && /^laya-onnx:typed-decisions@[a-f0-9]{12}$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readConfig(path: string): Promise<LayaConfig | null> {
  try {
    const value = JSON.parse(await readFile(path, "utf8"));
    return isConfig(value) ? value : null;
  } catch {
    return null;
  }
}

async function artifactPath(root: string, file: (typeof LAYA_FILES)[number]): Promise<string> {
  const path = join(root, file);
  const resolved = await realpath(path);
  if (!isInside(root, resolved)) throw new Error(`unsafe Laya artifact: ${file}`);
  const details = await lstat(path);
  if (!details.isFile() || details.isSymbolicLink())
    throw new Error(`Laya artifact is not a regular file: ${file}`);
  return resolved;
}

async function artifactPathForWrite(root: string, file: (typeof LAYA_FILES)[number]): Promise<string> {
  const path = resolve(root, file);
  if (!isInside(root, path)) throw new Error(`unsafe Laya destination: ${file}`);
  return path;
}

async function isSizedArtifact(
  root: string,
  file: (typeof LAYA_FILES)[number],
  size: number,
): Promise<boolean> {
  try {
    const path = await artifactPath(root, file);
    return (await stat(path)).size === size;
  } catch {
    return false;
  }
}

async function fileEntry(path: string): Promise<FileEntry> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { size, sha256: hash.digest("hex") };
}

async function requireAbsent(path: string): Promise<void> {
  try {
    await lstat(path);
    throw new Error(`Laya destination already exists: ${path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function isInside(root: string, path: string): boolean {
  const candidate = relative(root, path);
  return candidate !== "" && !candidate.startsWith("..") && !isAbsolute(candidate);
}
