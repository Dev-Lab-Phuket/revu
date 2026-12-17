import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { captureCase, type ServiceCase } from "./shared/case.ts";

const workspace = resolve(import.meta.dir, "../..");
const revision = "9edfdfb73dab85e739a73b6014fbc1b9e6d36574";
const pinned = ["src", "agents", "prompts", "package.json", "bun.lock", "bunfig.toml"];
const diff = Bun.spawnSync(["git", "diff", "--quiet", revision, "--", ...pinned], { cwd: workspace });
const extras = Bun.spawnSync(["git", "ls-files", "--others", "--exclude-standard", "--", ...pinned], { cwd: workspace });
if (diff.exitCode !== 0 || extras.exitCode !== 0 || extras.stdout.length !== 0) {
  throw new Error(`TypeScript reference does not match ${revision}`);
}

const registered = ["service_feedback", "service_fix", "poll_offline", "service_webhook"] as const;
const selected = Bun.argv.slice(2);
const bootstrap: Partial<Record<typeof registered[number], Record<string, ServiceCase>>> = {
  service_webhook: {
    service_webhook_status_empty: { args: ["webhook", "status", "--output-format", "json"], status: 0 },
  },
};
if (selected.some(name => !registered.some(lane => lane === name))) throw new Error("Unknown service lane");
for (const name of registered) {
  if (selected.length && !selected.includes(name)) continue;
  const location = join(import.meta.dir, name, "cases.ts");
  const lane: Record<string, ServiceCase> = (await Bun.file(location).exists()) ? (await import(location)).cases : {};
  for (const [id, spec] of Object.entries({ ...lane, ...bootstrap[name] })) {
    if (!id.startsWith(`${name}_`) || !/^[a-z0-9_]+$/.test(id)) throw new Error(`Invalid case: ${id}`);
    const destination = join(import.meta.dir, bootstrap[name]?.[id] ? "shared" : name, "expected");
    await mkdir(destination, { recursive: true });
    await captureCase(workspace, join(destination, `${id}.json`), spec);
  }
}
