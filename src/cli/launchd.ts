import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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
  runtime = { execPath: process.execPath, main: Bun.main },
): Promise<Pick<LaunchdOptions, "revuPath" | "revuArgs">> {
  const revuPath = await realpath(runtime.execPath);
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
