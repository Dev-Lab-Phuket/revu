import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LAYA_FILES,
  deriveLayaModelId,
  setupLayaBundle,
  verifyLayaBundle,
} from "../src/runner/laya-bundle.ts";

const provenance = {
  exporter_commit: "6478649e723122ca24bbf5fb69ed1010023c9750",
  revision: "55cf4c4ebb4ebe31b2550e8bdf3bd21b99753851",
};

test("derives a deterministic Laya model ID", () => {
  const hashes = ["a", "b", "c", "d", "e"].map((letter) => letter.repeat(64));
  expect(deriveLayaModelId(hashes)).toBe("laya-onnx:typed-decisions@cf904b3601b1");
});

test("setup copies, hashes, smokes, and verifies a local bundle", async () => {
  await withRoot(async (root) => {
    const source = join(root, "source");
    const destination = join(root, "bundle");
    await writeArtifacts(source, 1024);
    let smoked = false;

    const bundle = await setupLayaBundle(
      source,
      destination,
      { ...provenance, source_dir: source },
      async (smokeBundle) => {
        smoked = smokeBundle.dir.includes(".bundle-") && smokeBundle.max_len === 1024;
      },
    );

    expect(smoked).toBe(true);
    expect(bundle.dir).toBe(destination);
    expect(await verifyLayaBundle(destination)).toEqual(bundle);
    const manifest = JSON.parse(await readFile(join(destination, "revu-model.json"), "utf8"));
    expect(Object.keys(manifest.files)).toEqual([...LAYA_FILES]);
    expect(manifest.source.source_dir).toBe(source);
    expect(manifest.head_max_len).toBe(256);
  });
});

test("setup creates a missing destination parent and streams copied artifact hashes", async () => {
  await withRoot(async (root) => {
    const source = join(root, "source");
    const destination = join(root, "missing", "parent", "bundle");
    const onnx = "onnx-data-".repeat(300_000);
    await writeArtifacts(source, 1024, onnx);

    await setupLayaBundle(source, destination, provenance, async () => {});

    const manifest = JSON.parse(await readFile(join(destination, "revu-model.json"), "utf8"));
    expect(manifest.files["laya.onnx"]).toEqual({
      size: Buffer.byteLength(onnx),
      sha256: createHash("sha256").update(onnx).digest("hex"),
    });
  });
});

test("runtime verifier rejects malformed, extra, missing, and unsafe manifests", async () => {
  await withRoot(async (root) => {
    const source = join(root, "source");
    const destination = join(root, "bundle");
    await writeArtifacts(source, 1024);
    await setupLayaBundle(source, destination, provenance, async () => {});
    const manifestPath = join(destination, "revu-model.json");
    const original = JSON.parse(await readFile(manifestPath, "utf8"));

    await writeFile(manifestPath, "{");
    expect(await verifyLayaBundle(destination)).toBeNull();

    await writeManifest(manifestPath, {
      ...original,
      files: { ...original.files, "extra.onnx": original.files[LAYA_FILES[0]] },
    });
    expect(await verifyLayaBundle(destination)).toBeNull();

    const missing = { ...original, files: { ...original.files } };
    delete missing.files[LAYA_FILES[0]];
    await writeManifest(manifestPath, missing);
    expect(await verifyLayaBundle(destination)).toBeNull();

    await writeManifest(manifestPath, {
      ...original,
      files: { ...original.files, "../laya.onnx": original.files[LAYA_FILES[0]] },
    });
    expect(await verifyLayaBundle(destination)).toBeNull();

    await writeManifest(manifestPath, {
      ...original,
      source: { ...original.source, revision: "not-a-revision" },
    });
    expect(await verifyLayaBundle(destination)).toBeNull();

    await writeManifest(manifestPath, {
      ...original,
      model_id: "laya-onnx:typed-decisions@000000000000",
    });
    expect(await verifyLayaBundle(destination)).toBeNull();

    await writeManifest(manifestPath, { ...original, max_len: 1023 });
    expect(await verifyLayaBundle(destination)).toBeNull();
  });
});

test("runtime verifier rejects size mismatch and short config", async () => {
  await withRoot(async (root) => {
    const source = join(root, "source");
    const destination = join(root, "bundle");
    await writeArtifacts(source, 1024);
    await setupLayaBundle(source, destination, provenance, async () => {});
    await writeFile(join(destination, "laya.onnx"), "changed-size");
    expect(await verifyLayaBundle(destination)).toBeNull();

    const shortSource = join(root, "short-source");
    await writeArtifacts(shortSource, 1023);
    await expect(
      setupLayaBundle(shortSource, join(root, "short-bundle"), provenance, async () => {}),
    ).rejects.toThrow("invalid laya_config.json");
  });
});

test("setup rejects symlinked source artifacts", async () => {
  await withRoot(async (root) => {
    const source = join(root, "source");
    await writeArtifacts(source, 1024);
    const outside = join(root, "outside.onnx");
    await writeFile(outside, "outside");
    await unlink(join(source, "laya.onnx"));
    await symlink(outside, join(source, "laya.onnx"));

    await expect(setupLayaBundle(source, join(root, "bundle"), provenance, async () => {})).rejects.toThrow(
      "unsafe Laya artifact",
    );
  });
});

test("setup refuses existing destinations and cleans temporary bundles after failures", async () => {
  await withRoot(async (root) => {
    const source = join(root, "source");
    const destination = join(root, "bundle");
    await writeArtifacts(source, 1024);
    await mkdir(destination);
    await expect(setupLayaBundle(source, destination, provenance, async () => {})).rejects.toThrow(
      "already exists",
    );

    await rm(destination, { recursive: true });
    await expect(
      setupLayaBundle(source, destination, provenance, async () => {
        throw new Error("smoke failed");
      }),
    ).rejects.toThrow("smoke failed");
    expect(await pathExists(destination)).toBe(false);
    expect((await readdir(root)).filter((name) => name.startsWith(".bundle-")).length).toBe(0);

    await rm(join(source, LAYA_FILES[0]));
    await expect(setupLayaBundle(source, destination, provenance, async () => {})).rejects.toThrow();
    expect((await readdir(root)).filter((name) => name.startsWith(".bundle-")).length).toBe(0);
  });
});

async function writeArtifacts(dir: string, max_len: number, onnx = "onnx"): Promise<void> {
  await mkdir(join(dir, "tokenizer"), { recursive: true });
  await Promise.all([
    writeFile(join(dir, "laya.onnx"), onnx),
    writeFile(join(dir, "laya.onnx.data"), "data"),
    writeFile(join(dir, "laya_config.json"), JSON.stringify({ max_len, head_max_len: 256 })),
    writeFile(join(dir, "tokenizer/tokenizer.json"), "tokenizer"),
    writeFile(join(dir, "tokenizer/tokenizer_config.json"), "config"),
  ]);
}

async function writeManifest(path: string, manifest: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(manifest));
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    try {
      await readdir(path);
      return true;
    } catch {
      return false;
    }
  }
}

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "revu-laya-bundle-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
