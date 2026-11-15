import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertResolvedPackage } from "./helpers/resolved-package.ts";

const name = "@mariozechner/pi-ai";
const version = "0.73.1";

test("Bun-specific subpath resolution must match the declared import identity", () => {
  const root = mkdtempSync(join(tmpdir(), "revu-resolved-identity-"));
  try {
    const packageRoot = fixturePackage(root);
    const path = join(packageRoot, "package.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.exports["./oauth"] = { bun: "./dist/export-2.js", ...manifest.exports["./oauth"] };
    writeFileSync(path, JSON.stringify(manifest));
    expect(() => assertResolvedPackage(name, version, pathToFileURL(join(root, "pin.test.ts")))).toThrow(
      "resolved export identity mismatch",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
function fixturePackage(root: string, installedVersion = version, escapingExport = false) {
  const packageRoot = join(root, "node_modules", name);
  mkdirSync(join(packageRoot, "dist"), { recursive: true });
  const exports = Object.fromEntries(
    [".", "./oauth", "./openai-codex-responses"].map((key, index) => {
      const file = `dist/export-${index}`;
      writeFileSync(join(packageRoot, `${file}.js`), 'throw new Error("fixture must never be imported");');
      writeFileSync(join(packageRoot, `${file}.d.ts`), "export {};\n");
      return [key, { import: `./${file}.js`, types: `./${file}.d.ts` }];
    }),
  );
  writeFileSync(
    join(packageRoot, "package.json"),
    JSON.stringify({ name, version: installedVersion, type: "module", exports }),
  );
  if (escapingExport) {
    const other = join(root, "other.js");
    writeFileSync(other, 'throw new Error("wrong package");');
    rmSync(join(packageRoot, "dist/export-1.js"));
    symlinkSync(other, join(packageRoot, "dist/export-1.js"));
  }
  return packageRoot;
}

for (const nested of [false, true]) {
  test(`resolved package validates ${nested ? "nested worktree ancestor" : "root local"} installation without imports`, () => {
    const root = mkdtempSync(join(tmpdir(), "revu-resolved-pin-"));
    try {
      const packageRoot = fixturePackage(root);
      const from = nested ? join(root, ".worktrees", "branch", "test") : join(root, "test");
      mkdirSync(from, { recursive: true });
      const importer = pathToFileURL(join(from, "pin.test.ts"));
      expect(assertResolvedPackage(name, version, importer).root).toBe(realpathSync(packageRoot));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("resolved local wrong version cannot borrow a valid ancestor manifest", () => {
  const root = mkdtempSync(join(tmpdir(), "revu-resolved-wrong-"));
  try {
    fixturePackage(root);
    const local = join(root, ".worktrees", "branch");
    fixturePackage(local, "0.73.0");
    expect(() => assertResolvedPackage(name, version, pathToFileURL(join(local, "pin.test.ts")))).toThrow(
      "resolved package version mismatch",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolved subpath cannot escape the package selected by its root export", () => {
  const root = mkdtempSync(join(tmpdir(), "revu-resolved-export-"));
  try {
    fixturePackage(root, version, true);
    expect(() => assertResolvedPackage(name, version, pathToFileURL(join(root, "pin.test.ts")))).toThrow(
      "export escapes resolved package root",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing resolved package fails rather than skipping its pin", () => {
  const root = mkdtempSync(join(tmpdir(), "revu-resolved-missing-"));
  try {
    // Keep Bun resolution local instead of enabling its no-node_modules auto-install path.
    mkdirSync(join(root, "node_modules"));
    expect(() =>
      assertResolvedPackage(
        "@revu-fixture/nonexistent-pin",
        version,
        pathToFileURL(join(root, "pin.test.ts")),
      ),
    ).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
