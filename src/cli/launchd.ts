import { lstat, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
import { sanitizedChildEnv } from "../child-env.ts";
import { isCompiledBinary } from "../runner/optional-module.ts";

export const LAUNCHD_LABEL = "com.revu.poll";
export interface LaunchdOptions {
  revuPath: string;
  revuArgs?: readonly string[];
  configPath?: string;
  plistPath?: string;
  logDir?: string;
  path?: string;
}
export type Launchctl = (args: string[]) => Promise<void>;
export async function launchdCommand(
  runtime: { execPath: string; main: string; argv0?: string } = {
    execPath: process.execPath,
    main: Bun.main,
    argv0: process.argv0,
  },
): Promise<Pick<LaunchdOptions, "revuPath" | "revuArgs">> {
  const actual = await realpath(runtime.execPath);
  let revuPath = runtime.execPath;
  let bestDistance = Number.POSITIVE_INFINITY;
  const pathEntries = (process.env.PATH ?? "").split(delimiter);
  search: for (const name of new Set([runtime.argv0, basename(runtime.execPath)])) {
    if (!name) continue;
    const candidates = name.includes(sep) ? [name] : pathEntries.map((dir) => join(dir, name));
    for (const path of candidates) {
      const candidate = Bun.which(resolve(path));
      // Verify identity without pinning the resolved path in the plist.
      if (
        !candidate ||
        candidate === actual ||
        (await realpath(candidate).catch(() => undefined)) !== actual
      ) {
        continue;
      }
      // Prefer links nearer the executable: a linked ancestor can merely
      // disguise a version directory. Keep discovery order for equal ranks.
      let component = candidate;
      for (let distance = 0; distance < bestDistance && dirname(component) !== component; distance++) {
        if ((await lstat(component).catch(() => undefined))?.isSymbolicLink()) {
          revuPath = candidate;
          bestDistance = distance;
          if (distance === 0) break search;
          break;
        }
        component = dirname(component);
      }
    }
  }
  return isCompiledBinary(runtime.main)
    ? { revuPath }
    : { revuPath, revuArgs: [await realpath(runtime.main)] };
}

export function defaultPlistPath(): string {
  return join(homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}
export function defaultLogDir(): string {
  return join(homedir(), "Library", "Logs", "revu");
}
export function launchdPlist(opts: LaunchdOptions): string {
  if (!opts.revuPath.startsWith("/")) throw new Error("revu executable must be absolute");
  const logs = opts.logDir ?? defaultLogDir();
  const out = join(logs, "poll.out.log");
  const err = join(logs, "poll.err.log");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(LAUNCHD_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(opts.revuPath)}</string>${(opts.revuArgs ?? []).map((arg) => `<string>${xml(arg)}</string>`).join("")}
    <string>poll</string>
    <string>--once</string>${
      opts.configPath
        ? `
    <string>--config</string>
    <string>${xml(opts.configPath)}</string>`
        : ""
    }
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(opts.path ?? process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin")}</string>
  </dict>
  <key>StartInterval</key><integer>600</integer>
  <key>StandardOutPath</key><string>${xml(out)}</string>
  <key>StandardErrorPath</key><string>${xml(err)}</string>
</dict>
</plist>
`;
}
export async function installLaunchd(opts: LaunchdOptions, launchctl?: Launchctl): Promise<string> {
  const plistPath = opts.plistPath ?? defaultPlistPath();
  await mkdir(dirname(plistPath), { recursive: true });
  await mkdir(opts.logDir ?? defaultLogDir(), { recursive: true });
  const tmp = `${plistPath}.tmp-${process.pid}`;
  await writeFile(tmp, launchdPlist(opts), { mode: 0o644 });
  await rename(tmp, plistPath);
  const domain = `gui/${process.getuid?.() ?? 0}`;
  try {
    await (launchctl ?? defaultLaunchctl)(["bootout", domain, plistPath]);
  } catch {}
  await (launchctl ?? defaultLaunchctl)(["bootstrap", domain, plistPath]);
  await (launchctl ?? defaultLaunchctl)(["kickstart", "-k", `${domain}/${LAUNCHD_LABEL}`]);
  return plistPath;
}
export async function removeLaunchd(plistPath = defaultPlistPath(), launchctl?: Launchctl): Promise<void> {
  const domain = `gui/${process.getuid?.() ?? 0}`;
  try {
    await (launchctl ?? defaultLaunchctl)(["bootout", domain, plistPath]);
  } catch {}
  await rm(plistPath, { force: true });
}
async function defaultLaunchctl(args: string[]): Promise<void> {
  const proc = Bun.spawn(["launchctl", ...args], {
    env: sanitizedChildEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code) throw new Error(stderr.trim() || `launchctl exited ${code}`);
}
function xml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
