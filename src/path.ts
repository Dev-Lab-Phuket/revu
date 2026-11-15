import { realpath } from "node:fs/promises";
import { posix, resolve, win32 } from "node:path";
import { sanitizedGitEnv } from "./child-env.ts";

export function expandPath(value: string): string {
  if (value === "~") return process.env.HOME ?? value;
  if (value.startsWith("~/")) return resolve(process.env.HOME ?? ".", value.slice(2));
  return resolve(value);
}

export async function canonicalPath(value: string): Promise<string> {
  const path = expandPath(value);
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

export async function canonicalRepoPaths(paths: readonly string[]): Promise<Record<string, string>> {
  const entries = await Promise.all(
    paths.map(async (path) => {
      const expanded = expandPath(path);
      const cwd = await canonicalPath(expanded);
      try {
        const proc = Bun.spawn(["git", "config", "--get", "remote.origin.url"], {
          cwd,
          env: sanitizedGitEnv(),
          stdout: "pipe",
          stderr: "ignore",
        });
        const [url, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
        return code === 0 ? { [parseGithubOrigin(url)]: cwd, [expanded]: cwd } : { [expanded]: cwd };
      } catch {
        return { [expanded]: cwd };
      }
    }),
  );
  return Object.assign({}, ...entries);
}

export function isRepoRelativePath(value: string): boolean {
  if (value.length === 0 || value.startsWith("~") || /^[a-zA-Z]:/.test(value)) return false;
  if (posix.isAbsolute(value) || win32.isAbsolute(value)) return false;
  return !value.split(/[\\/]+/).includes("..");
}

const GITHUB_OWNER = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?";
const GITHUB_REPO = "(?=.*[A-Za-z0-9_-])[A-Za-z0-9._-]{1,100}";
const GITHUB_RE = new RegExp(`^https://github\\.com/(${GITHUB_OWNER})/(${GITHUB_REPO})(?:\\.git)?/?$`);
const GITHUB_SSH_RE = new RegExp(`^ssh://git@github\\.com/(${GITHUB_OWNER})/(${GITHUB_REPO})(?:\\.git)?/?$`);
const GITHUB_SCP_RE = new RegExp(`^git@github\\.com:(${GITHUB_OWNER})/(${GITHUB_REPO})(?:\\.git)?/?$`);
export function parseGithubOrigin(url: string): string {
  const trimmed = url.trim();
  const https = GITHUB_RE.exec(trimmed);
  const ssh = GITHUB_SSH_RE.exec(trimmed);
  const scp = GITHUB_SCP_RE.exec(trimmed);
  const match = https ?? ssh ?? scp;
  if (!match?.[1] || !match[2]) throw new Error(`unsupported GitHub origin: ${url}`);
  const repo = match[2].replace(/\.git$/i, "").toLowerCase();
  if (!repo) throw new Error(`unsupported GitHub origin: ${url}`);
  return `${match[1].toLowerCase()}/${repo}`;
}
