import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Inspect resolution only: never import fixture modules into the process cache. */
export function assertResolvedPackage(name: string, version: string, importer: URL) {
  const from = dirname(fileURLToPath(importer));
  const entry = realpathSync(Bun.resolveSync(name, from));
  let root = dirname(entry);
  while (!existsSync(resolve(root, "package.json"))) {
    const parent = dirname(root);
    assert.notEqual(parent, root, "resolved entry has no package manifest");
    root = parent;
  }
  const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  assert.equal(manifest.name, name, "resolved package name mismatch");
  assert.equal(manifest.version, version, "resolved package version mismatch");
  for (const [subpath, target] of Object.entries(manifest.exports) as [
    string,
    { import: string; types: string },
  ][]) {
    const specifier = subpath === "." ? name : name + subpath.slice(1);
    for (const field of ["import", "types"] as const) {
      assert.equal(typeof target[field], "string", `missing ${field} export`);
      assert.ok(target[field].startsWith("./"), "export target must be package relative");
      const path = realpathSync(resolve(root, target[field]));
      const local = relative(root, path);
      assert.ok(
        local !== ".." && !local.startsWith(`..${sep}`) && !isAbsolute(local),
        "export escapes resolved package root",
      );
      if (field === "import")
        assert.equal(
          realpathSync(Bun.resolveSync(specifier, from)),
          path,
          "resolved export identity mismatch",
        );
    }
  }
  return { manifest, root };
}
