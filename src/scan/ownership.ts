import { sanitizedChildEnv } from "../child-env.ts";
import {
  type Codeowners,
  isSafeRepoPath,
  loadCodeowners,
  matchCodeowners,
  validOwner,
} from "./codeowners.ts";

export const OWNERSHIP_MAX_DIAGNOSTICS = 20;
const OWNERSHIP_GIT_TIMEOUT_MS = 10_000;
const OWNERSHIP_GIT_OUTPUT_LIMIT = 1024 * 1024;
export type OwnershipCommandRunner = (
  cwd: string,
  argv: string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;
type OwnershipProcess = {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(signal?: "SIGTERM" | "SIGKILL"): void;
};
type OwnershipSpawn = (
  argv: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdout: "pipe"; stderr: "pipe" },
) => OwnershipProcess;
export interface OwnerResolution {
  owners: string[];
  source: "codeowners" | "blame" | "fallback" | "none";
  rule?: string;
  diagnostics: string[];
}
export interface ResolveOwnershipOptions {
  cwd: string;
  file: string;
  line: number;
  head: string;
  fallbackOwner?: string;
  codeowners?: Codeowners;
  run?: OwnershipCommandRunner;
  spawn?: OwnershipSpawn;
  timeoutMs?: number;
}

export async function resolveOwnership(options: ResolveOwnershipOptions): Promise<OwnerResolution> {
  const diagnostics: string[] = [];
  const fallback = fallbackResolution(options.fallbackOwner, diagnostics);
  if (!isSafeRepoPath(options.file) || !Number.isInteger(options.line) || options.line < 1) {
    diagnostic(diagnostics, "invalid finding location");
    return fallback;
  }
  const codeowners = options.codeowners ?? (await loadCodeowners(options.cwd));
  for (const value of codeowners.diagnostics) diagnostic(diagnostics, value);
  const rule = matchCodeowners(codeowners, options.file);
  if (rule) return { owners: [...rule.owners], source: "codeowners", rule: rule.pattern, diagnostics };
  try {
    const result = await (
      options.run ?? ((cwd, argv) => runGit(cwd, argv, options.spawn, options.timeoutMs))
    )(options.cwd, [
      "git",
      "blame",
      "--line-porcelain",
      "-L",
      `${options.line},${options.line}`,
      options.head,
      "--",
      options.file,
    ]);
    if (result.code === 0) {
      const blamed = parseBlameOwner(result.stdout);
      if (blamed) return { owners: [blamed], source: "blame", diagnostics };
      diagnostic(diagnostics, "git blame returned no valid author-mail");
    } else diagnostic(diagnostics, "git blame failed");
  } catch {
    diagnostic(diagnostics, "git blame unavailable");
  }
  return fallback;
}

export function parseBlameOwner(output: string): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("\t")) break;
    if (!line.startsWith("author-mail ")) continue;
    const value = line.slice("author-mail ".length).trim();
    const address = value.startsWith("<") && value.endsWith(">") ? value.slice(1, -1) : "";
    return validOwner(address) && !address.startsWith("@") ? address : undefined;
  }
  return undefined;
}
async function runGit(
  cwd: string,
  argv: string[],
  spawn?: OwnershipSpawn,
  timeoutMs = OWNERSHIP_GIT_TIMEOUT_MS,
) {
  const start = spawn ?? ((value, options) => Bun.spawn(value, options) as unknown as OwnershipProcess);
  const proc = start(argv, { cwd, env: sanitizedChildEnv(), stdout: "pipe", stderr: "pipe" });
  let aborted = false;
  let kill: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (aborted) return;
    aborted = true;
    proc.kill("SIGTERM");
    kill = setTimeout(() => proc.kill("SIGKILL"), 1_000);
    kill.unref?.();
  };
  const timeout = setTimeout(stop, timeoutMs);
  timeout.unref?.();
  try {
    const [stdout, stderr, code] = await Promise.all([
      readBounded(proc.stdout, stop),
      readBounded(proc.stderr, stop),
      proc.exited,
    ]);
    if (aborted || stdout === undefined || stderr === undefined)
      throw new Error("git blame output unavailable");
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timeout);
    if (kill) clearTimeout(kill);
    if (aborted) proc.kill("SIGKILL");
  }
}
async function readBounded(
  stream: ReadableStream<Uint8Array>,
  stop: () => void,
): Promise<string | undefined> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.byteLength;
      if (size > OWNERSHIP_GIT_OUTPUT_LIMIT) {
        stop();
        return undefined;
      }
      chunks.push(value);
    }
    return new TextDecoder().decode(Bun.concatArrayBuffers(chunks));
  } finally {
    reader.releaseLock();
  }
}
function fallbackResolution(fallbackOwner: string | undefined, diagnostics: string[]): OwnerResolution {
  if (
    fallbackOwner &&
    (validOwner(fallbackOwner) || /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(fallbackOwner))
  )
    return {
      owners: [fallbackOwner.includes("@") ? fallbackOwner : `@${fallbackOwner}`],
      source: "fallback",
      diagnostics,
    };
  if (fallbackOwner) diagnostic(diagnostics, "invalid fallback owner");
  return { owners: [], source: "none", diagnostics };
}
function diagnostic(diagnostics: string[], value: string): void {
  if (diagnostics.length < OWNERSHIP_MAX_DIAGNOSTICS) diagnostics.push(value);
}
