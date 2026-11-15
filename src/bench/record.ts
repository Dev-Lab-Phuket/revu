import { link, lstat, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import {
  type AllReviewThreadsResult,
  type PrRef,
  type VcsProvider,
  stripAgentPrompt,
} from "../vcs/provider.ts";
import { type Golden, MAX_SNAPSHOT_BYTES, parseGolden, serializeGolden } from "./index.ts";

export function goldenPath(root: string, repo: string, pr: number): string {
  const [owner, name] = repo.split("/");
  if (
    !owner ||
    !name ||
    owner !== owner.toLowerCase() ||
    name !== name.toLowerCase() ||
    !/^[a-z0-9][a-z0-9._-]*$/.test(owner) ||
    !/^[a-z0-9][a-z0-9._-]*$/.test(name) ||
    !Number.isInteger(pr) ||
    pr < 1
  )
    throw new Error("unsafe golden path");
  return path.join(root, ".revu", "bench", owner, name, `${pr}.yaml`);
}

export function goldenFromThreads(
  result: AllReviewThreadsResult,
  captured_at = new Date().toISOString(),
): Golden {
  if (!result.complete || !result.head_sha || !result.base_sha) throw new Error("incomplete thread capture");
  return parseGolden({
    version: 1,
    repo: result.repo,
    pr: result.pr,
    head_sha: result.head_sha,
    base_sha: result.base_sha,
    captured_at,
    complete: true,
    entries: result.threads.map((thread) => {
      const body = stripAgentPrompt(thread.root?.body ?? "[missing root comment]");
      const title =
        body
          .split(/\r?\n/)
          .find((line) => line.trim() && !/<!-- revu:[^>]* -->/.test(line))
          ?.trim()
          .slice(0, 240) || "[missing root comment]";
      return {
        thread_id: thread.id,
        comment_id: thread.root?.id ?? null,
        file: thread.file,
        line: thread.start_line ?? thread.line,
        ...(thread.start_line != null && thread.line != null && thread.line > thread.start_line
          ? { end_line: thread.line }
          : {}),
        side: thread.side,
        original_line: thread.original_start_line ?? thread.original_line,
        original_commit: thread.original_commit,
        source: thread.root?.author || null,
        fingerprint: thread.fingerprint,
        title,
        body,
        source_kind: thread.root?.author_type === "Bot" ? "bot" : thread.root?.author ? "human" : "unknown",
        resolved: thread.resolved,
        outdated: thread.outdated,
        minimized: thread.minimized,
        verdict: "unknown",
      };
    }),
  });
}

export async function captureGolden(
  provider: Pick<VcsProvider, "listAllThreads">,
  ref: PrRef,
  captured_at?: string,
  signal?: AbortSignal,
): Promise<Golden> {
  if (!provider.listAllThreads)
    throw new Error("VCS provider does not support complete review-thread capture");
  return goldenFromThreads(await provider.listAllThreads(ref, signal ? { signal } : {}), captured_at);
}

/** Atomically publish once; an existing golden is immutable. */
export async function writeGolden(root: string, golden: Golden): Promise<string> {
  const value = parseGolden(golden);
  const target = goldenPath(root, value.repo, value.pr);
  const base = path.resolve(root);
  const directory = path.dirname(target);
  if (!target.startsWith(`${base}${path.sep}`)) throw new Error("golden path escapes root");
  await ensureSafeDirectory(base, directory);
  const text = YAML.stringify(JSON.parse(serializeGolden(value)));
  if (Buffer.byteLength(text) > MAX_SNAPSHOT_BYTES) throw new Error("golden exceeds byte limit");
  const temp = path.join(directory, `.${value.pr}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    await writeFile(temp, text, { flag: "wx" });
    await link(temp, target);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("golden already exists");
    throw error;
  } finally {
    await rm(temp, { force: true });
  }
  return target;
}

async function ensureSafeDirectory(base: string, directory: string): Promise<void> {
  const relative = path.relative(base, directory);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error("golden path escapes root");
  let current = base;
  await assertDirectory(current);
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    try {
      await assertDirectory(current);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        await mkdir(current);
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        await assertDirectory(current);
      }
    }
  }
}

async function assertDirectory(value: string): Promise<void> {
  const stat = await lstat(value);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("golden path symlink escape");
}
