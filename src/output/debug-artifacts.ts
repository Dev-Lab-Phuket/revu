import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { MAX_REVIEWER_ATTEMPTS } from "../provenance.ts";
import { redact } from "../runner/transport.ts";

export const DEBUG_PROMPT_MAX_BYTES = 1024 * 1024;
export const DEBUG_RUN_MAX_BYTES = 8 * 1024 * 1024;
export const DEBUG_ARTIFACT_WARNING = "Debug artifact capture unavailable; review continues unchanged.";
export type ApplicationPromptSink = (attempt: { task_id: string; attempt: number; prompt: string }) => void;

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
function safeId(id: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) throw new Error("unsafe diagnostic identity");
}
/** Reject symlinks in every existing ancestor. The owner controls the state root. */
function directory(path: string, create = false): void {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for (const part of absolute.slice(current.length).split("/").filter(Boolean)) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("unsafe diagnostics directory");
    } catch (error) {
      if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      mkdirSync(current, { mode: 0o700 });
    }
  }
}
/** The state root is owner-controlled; concurrent same-owner ancestor swaps are out of scope. */
function exclusive(path: string, text: string): void {
  if (typeof constants.O_NOFOLLOW !== "number" || constants.O_NOFOLLOW === 0)
    throw new Error("safe diagnostic writes unavailable");
  directory(dirname(path));
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    if (!fstatSync(fd).isFile()) throw new Error("unsafe diagnostic file");
    fchmodSync(fd, 0o600);
    writeFileSync(fd, text, "utf8");
  } finally {
    closeSync(fd);
  }
}
function bounded(text: string, bytes: number): string {
  const buffer = Buffer.from(text);
  if (buffer.length <= bytes) return text;
  let end = bytes;
  while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString("utf8");
}

/** No filesystem access until an opted-in reviewer attempt actually dispatches.
 * Recognizable-secret redaction is not exhaustive; artifacts remain private/sensitive. */
export function createDebugArtifactSink(input: {
  statePath: string;
  runId: string;
  reviewRoot?: string;
  warn?: (text: string) => void;
}): { capture: ApplicationPromptSink; path: string } {
  const root = join(dirname(input.statePath), "diagnostics");
  const path = join(root, input.runId);
  let initialized = false;
  let disabled = false;
  let used = 0;
  const warn = () => {
    try {
      input.warn?.(DEBUG_ARTIFACT_WARNING);
    } catch {}
  };
  const capture: ApplicationPromptSink = ({ task_id, attempt, prompt }) => {
    if (disabled) return;
    try {
      safeId(input.runId);
      if (!/^[A-Za-z0-9_.:-]{1,512}$/.test(task_id)) throw new Error("unsafe task identity");
      if (
        !isAbsolute(input.statePath) ||
        (input.reviewRoot &&
          (path === resolve(input.reviewRoot) || path.startsWith(`${resolve(input.reviewRoot)}/`)))
      )
        throw new Error("unsafe diagnostics root");
      if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > MAX_REVIEWER_ATTEMPTS)
        throw new Error("unsafe attempt");
      if (!initialized) {
        directory(root, true);
        if ((lstatSync(root).mode & 0o777) !== 0o700) throw new Error("unsafe diagnostic permissions");
        mkdirSync(path, { mode: 0o700 }); // create-only run root, never reuse/overwrite
        initialized = true;
      }
      directory(path);
      const key = `${digest(task_id)}-${attempt}`;
      const redacted = redact(prompt, undefined);
      const remaining = Math.max(0, DEBUG_RUN_MAX_BYTES - used - 2048);
      const text = bounded(redacted, Math.min(DEBUG_PROMPT_MAX_BYTES, remaining));
      const omitted = remaining === 0;
      const basename = `${key}.prompt.txt`;
      const manifest = {
        schema: 1,
        run_id: input.runId,
        task_id,
        attempt,
        status: omitted ? "omitted" : "captured",
        original_application_digest: digest(prompt),
        original_application_bytes: Buffer.byteLength(prompt),
        redacted: prompt !== redacted,
        truncated: !omitted && text !== redacted,
        exact: !omitted && prompt === text,
        ...(omitted
          ? { reason: "run-byte-limit" }
          : { basename, artifact_digest: digest(text), artifact_bytes: Buffer.byteLength(text) }),
      };
      const json = JSON.stringify(manifest);
      if (Buffer.byteLength(json) > 2048 || used + Buffer.byteLength(json) > DEBUG_RUN_MAX_BYTES) {
        disabled = true;
        warn();
        return;
      }
      // Reserve first: failed writes never permit a later attempt to exceed the bound.
      used += Buffer.byteLength(json) + (omitted ? 0 : Buffer.byteLength(text));
      if (!omitted) exclusive(join(path, basename), text);
      exclusive(join(path, `${key}.json`), json);
    } catch {
      disabled = true;
      warn();
    }
  };
  return { capture, path };
}
