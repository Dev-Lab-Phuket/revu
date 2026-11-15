import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { DENIED_PATH, safePath } from "../fix/diff.ts";
import { MAX_FIX_FILE_BYTES, type WriteScope, type WriteScopeEntry } from "../runner/runner.ts";
import { BUDGET_EXHAUSTED } from "./budget.ts";
import { canonicalWorktreeRoot, resolveToolPath } from "./path.ts";
import type { ToolDefinition } from "./types.ts";

const schema = z.object({ path: z.string(), old_text: z.string(), new_text: z.string() }).strict();
type EditInput = z.infer<typeof schema>;
type EditError =
  | "PATH_DENIED"
  | "CONTENT_INVALID"
  | "FILE_TOO_LARGE"
  | "STALE_CONTENT"
  | "IO_FAILED"
  | "ABORTED";
export type EditResult = { ok: true; changed: boolean } | { ok: false; error: EditError };
const TEXT_LIMIT = 64 * 1024;

function textValid(value: string): boolean {
  return !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value);
}

function entryValid(entry: WriteScopeEntry): boolean {
  return (
    !!entry &&
    typeof entry.path === "string" &&
    textValid(entry.path) &&
    safePath(entry.path) &&
    !isAbsolute(entry.path) &&
    !/^[a-z]:/i.test(entry.path) &&
    !DENIED_PATH.test(entry.path) &&
    (entry.mode === "100644" || entry.mode === "100755") &&
    Number.isInteger(entry.permissions) &&
    entry.permissions >= 0 &&
    entry.permissions <= 0o777 &&
    (entry.permissions & 0o100 ? "100755" : "100644") === entry.mode
  );
}

/** Structural and filesystem refusal before Direct's first provider request. */
export async function validWriteScope(scope: WriteScope | undefined, cwd: string): Promise<boolean> {
  try {
    if (
      !scope ||
      typeof scope.root !== "string" ||
      !Object.isFrozen(scope) ||
      scope.maxFileBytes !== MAX_FIX_FILE_BYTES ||
      !Array.isArray(scope.files) ||
      !scope.files.length ||
      !Object.isFrozen(scope.files) ||
      (await canonicalWorktreeRoot(cwd)) !== scope.root ||
      (await canonicalWorktreeRoot(scope.root)) !== scope.root
    )
      return false;
    const seen = new Set<string>();
    for (const entry of scope.files) {
      if (!entryValid(entry) || !Object.isFrozen(entry) || seen.has(entry.path)) return false;
      seen.add(entry.path);
      const path = join(scope.root, entry.path);
      const safe = await resolveToolPath(scope.root, entry.path);
      const stat = await lstat(path);
      if (
        safe.realPath !== path ||
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.mode & 0o7000 ||
        (stat.mode & 0o777) !== entry.permissions ||
        stat.size > scope.maxFileBytes
      )
        return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function createEditTool(
  scope: WriteScope,
): ToolDefinition<EditInput, EditResult | typeof BUDGET_EXHAUSTED | { ok: false; error: "invalid input" }> {
  return {
    name: "edit_file",
    schema,
    weight: () => 1,
    run: async (input, ctx) => {
      const parsed = schema.safeParse(input);
      if (!ctx.budget.charge(1).ok) return BUDGET_EXHAUSTED;
      if (!parsed.success) {
        ctx.evidence.record("edit_file", input, "error");
        return { ok: false, error: "invalid input" };
      }
      const args = parsed.data;
      const result = await (async (): Promise<EditResult> => {
        let temp: string | undefined;
        const fail = (error: EditError): EditResult => ({ ok: false, error });
        try {
          if (ctx.signal?.aborted) return fail("ABORTED");
          // Exact membership precedes any filesystem access; no model path normalization.
          const entry = scope.files.find((entry) => entry.path === args.path);
          if (!entry || !entryValid(entry)) return fail("PATH_DENIED");
          let target: string;
          try {
            if ((await canonicalWorktreeRoot(ctx.root)) !== scope.root) return fail("PATH_DENIED");
            const safe = await resolveToolPath(scope.root, args.path, ctx.ignore);
            target = join(scope.root, args.path);
            if (safe.realPath !== target) return fail("PATH_DENIED");
          } catch {
            return fail("PATH_DENIED");
          }
          const before = await lstat(target);
          if (
            !before.isFile() ||
            before.isSymbolicLink() ||
            before.mode & 0o7000 ||
            (before.mode & 0o777) !== entry.permissions
          )
            return fail("PATH_DENIED");
          if (!textValid(args.old_text) || !textValid(args.new_text) || !args.old_text.length)
            return fail("CONTENT_INVALID");
          if (
            Buffer.byteLength(args.old_text) > TEXT_LIMIT ||
            Buffer.byteLength(args.new_text) > TEXT_LIMIT ||
            before.size > scope.maxFileBytes
          )
            return fail("FILE_TOO_LARGE");
          const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
          const buffer = Buffer.alloc(scope.maxFileBytes + 1);
          let length = 0;
          try {
            while (length < buffer.length) {
              if (ctx.signal?.aborted) return fail("ABORTED");
              const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
              if (!bytesRead) break;
              length += bytesRead;
            }
          } finally {
            await handle.close();
          }
          if (length > scope.maxFileBytes) return fail("FILE_TOO_LARGE");
          let current: string;
          try {
            current = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
              buffer.subarray(0, length),
            );
          } catch {
            return fail("CONTENT_INVALID");
          }
          if (!textValid(current)) return fail("CONTENT_INVALID");
          const at = current.indexOf(args.old_text);
          if (at < 0 || current.indexOf(args.old_text, at + 1) >= 0) return fail("STALE_CONTENT");
          const updated = current.slice(0, at) + args.new_text + current.slice(at + args.old_text.length);
          const bytes = Buffer.from(updated, "utf8");
          if (bytes.length > scope.maxFileBytes) return fail("FILE_TOO_LARGE");
          if (ctx.signal?.aborted) return fail("ABORTED");
          if (updated === current) return { ok: true, changed: false };
          const candidate = join(dirname(target), `.revu-edit-${randomUUID()}`);
          const output = await open(
            candidate,
            constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
            0o600,
          );
          temp = candidate;
          try {
            await output.chmod(entry.permissions);
            await output.writeFile(bytes);
          } finally {
            await output.close();
          }
          // One sequential writer, no concurrent untrusted process: no inode/descriptor framework.
          const after = await lstat(target);
          if (
            !after.isFile() ||
            after.isSymbolicLink() ||
            after.mode !== before.mode ||
            after.size !== before.size
          )
            return fail("STALE_CONTENT");
          if (ctx.signal?.aborted) return fail("ABORTED");
          await rename(temp, target);
          temp = undefined;
          return { ok: true, changed: true };
        } catch {
          return fail(ctx.signal?.aborted ? "ABORTED" : "IO_FAILED");
        } finally {
          if (temp) await unlink(temp).catch(() => undefined);
        }
      })().catch((): EditResult => ({ ok: false, error: "IO_FAILED" }));
      ctx.evidence.record("edit_file", args, result.ok ? "completed" : "error", { path: args.path });
      return result;
    },
  };
}
