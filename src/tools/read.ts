import { open, stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import { type Declaration, type DeclarationParse, parseDeclarations } from "../input/declarations.ts";
import { BUDGET_EXHAUSTED } from "./budget.ts";
import { resolveToolPath } from "./path.ts";
import type { ToolDefinition } from "./types.ts";

const MAX_LINES = 400;
const MAX_BYTES = 256 * 1024;
const MAX_LINE_CHARS = 2_000;
const truncatedNotice = "Output truncated at 400 lines, 256 KiB, or 2,000 characters per line.";

const rangeSchema = z
  .object({
    path: z.string().min(1),
    start_line: z.number().int().positive().optional(),
    end_line: z.number().int().positive().optional(),
  })
  .superRefine((input, context) => {
    if ((input.start_line === undefined) !== (input.end_line === undefined))
      context.addIssue({ code: "custom", message: "start_line and end_line must be provided together" });
    if (input.start_line !== undefined && input.end_line !== undefined && input.end_line < input.start_line)
      context.addIssue({ code: "custom", message: "end_line must not precede start_line" });
  });

const pathSchema = z.object({ path: z.string().min(1) });

type ReadFileInput = z.infer<typeof rangeSchema>;
type ReadSignaturesInput = z.infer<typeof pathSchema>;
type ToolError = { ok: false; error: string };

export type ReadFileResult =
  | ToolError
  | {
      ok: true;
      path: string;
      start_line: number;
      end_line: number;
      content: string;
      truncated: boolean;
      notice?: string;
    };
export type ReadSignaturesResult =
  | ToolError
  | {
      ok: true;
      path: string;
      status: DeclarationParse["status"];
      declarations: Declaration[];
      truncated: boolean;
      notice?: string;
    };

export const readFile: ToolDefinition<ReadFileInput, ReadFileResult | typeof BUDGET_EXHAUSTED> = {
  name: "read_file",
  schema: rangeSchema,
  weight: (input) =>
    input.start_line === undefined ||
    input.end_line === undefined ||
    input.end_line - input.start_line + 1 >= MAX_LINES
      ? 3
      : 1,
  run: async (input, ctx) => {
    const parsed = rangeSchema.safeParse(input);
    if (!parsed.success) {
      if (!ctx.budget.charge(1).ok) return BUDGET_EXHAUSTED;
      ctx.evidence.record("read_file", input, "error");
      return { ok: false, error: "invalid input" };
    }
    if (!ctx.budget.charge(readFile.weight(parsed.data)).ok) return BUDGET_EXHAUSTED;
    try {
      throwIfAborted(ctx.signal);
      const safe = await resolveToolPath(ctx.root, parsed.data.path, ctx.ignore);
      const result = await readLines(safe.realPath, parsed.data.start_line, parsed.data.end_line, ctx.signal);
      ctx.evidence.record("read_file", parsed.data, "completed", { path: safe.path });
      return { ok: true, path: safe.path, ...result };
    } catch (error) {
      ctx.evidence.record("read_file", parsed.data, "error", { path: parsed.data.path });
      return failure(error, ctx.signal);
    }
  },
};

export const readSignatures: ToolDefinition<
  ReadSignaturesInput,
  ReadSignaturesResult | typeof BUDGET_EXHAUSTED
> = {
  name: "read_signatures",
  schema: pathSchema,
  weight: () => 1,
  run: async (input, ctx) => {
    const parsed = pathSchema.safeParse(input);
    if (!parsed.success) {
      if (!ctx.budget.charge(1).ok) return BUDGET_EXHAUSTED;
      ctx.evidence.record("read_signatures", input, "error");
      return { ok: false, error: "invalid input" };
    }
    if (!ctx.budget.charge(1).ok) return BUDGET_EXHAUSTED;
    try {
      throwIfAborted(ctx.signal);
      const safe = await resolveToolPath(ctx.root, parsed.data.path, ctx.ignore);
      const source = await readBoundedFile(safe.realPath, ctx.signal);
      throwIfAborted(ctx.signal);
      const result = parseDeclarations(safe.path, source);
      const declarations = result.status === "ok" ? result.declarations.slice(0, MAX_LINES) : [];
      const truncated = result.status === "ok" && result.declarations.length > declarations.length;
      ctx.evidence.record("read_signatures", parsed.data, "completed", { path: safe.path });
      return {
        ok: true,
        path: safe.path,
        status: result.status,
        declarations,
        truncated,
        ...(truncated ? { notice: "Output truncated after 400 declarations." } : {}),
      };
    } catch (error) {
      ctx.evidence.record("read_signatures", parsed.data, "error", { path: parsed.data.path });
      return failure(error, ctx.signal);
    }
  },
};

async function readBoundedFile(path: string, signal?: AbortSignal): Promise<string> {
  const metadata = await stat(path);
  if (!metadata.isFile()) throw new Error("not a regular file");
  if (metadata.size > MAX_BYTES) throw new Error("file exceeds signature read limit");
  throwIfAborted(signal);
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(metadata.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    throwIfAborted(signal);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function readLines(
  path: string,
  startLine?: number,
  endLine?: number,
  signal?: AbortSignal,
): Promise<Omit<Extract<ReadFileResult, { ok: true }>, "ok" | "path">> {
  const metadata = await stat(path);
  if (!metadata.isFile()) throw new Error("not a regular file");
  const start = startLine ?? 1;
  const stop = Math.min(endLine ?? Number.POSITIVE_INFINITY, start + MAX_LINES - 1);
  const boundedRange = endLine !== undefined && endLine <= start + MAX_LINES - 1;
  const lines: string[] = [];
  let line = 1;
  let current = "";
  let currentBytes = 0;
  let outputBytes = 0;
  let finished = false;
  let truncated = false;
  const decoder = new StringDecoder("utf8");
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(64 * 1024);
    while (!finished) {
      throwIfAborted(signal);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      collect(decoder.write(buffer.subarray(0, bytesRead)));
    }
    if (!finished) collect(decoder.end(), true);
  } finally {
    await handle.close();
  }
  if (!lines.length && startLine !== undefined) throw new Error("range starts beyond end of file");
  return {
    start_line: start,
    end_line: lines.length ? start + lines.length - 1 : 0,
    content: lines.join("\n"),
    truncated,
    ...(truncated ? { notice: truncatedNotice } : {}),
  };

  function collect(value: string, final = false): void {
    for (let index = 0; index < value.length && !finished; index++) {
      const character = value.charAt(index);
      if (line > stop) {
        if (!boundedRange) truncated = true;
        finished = true;
        break;
      }
      if (character === "\n") {
        finishLine();
        line += 1;
        if (line > stop && boundedRange) finished = true;
        continue;
      }
      if (line < start) continue;
      const bytes = Buffer.byteLength(character);
      if (current.length >= MAX_LINE_CHARS) {
        truncated = true;
        continue;
      }
      if (outputBytes + (lines.length ? 1 : 0) + currentBytes + bytes > MAX_BYTES) {
        finishLine();
        truncated = true;
        finished = true;
        break;
      }
      current += character;
      currentBytes += bytes;
    }
    if (final && !finished && current && line >= start && line <= stop) finishLine();
  }

  function finishLine(): void {
    if (line < start || line > stop) return;
    if (current.endsWith("\r")) {
      current = current.slice(0, -1);
      currentBytes -= 1;
    }
    outputBytes += (lines.length ? 1 : 0) + currentBytes;
    lines.push(current);
    current = "";
    currentBytes = 0;
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("aborted");
}

function failure(error: unknown, signal?: AbortSignal): ToolError {
  if (signal?.aborted || (error instanceof Error && error.message === "aborted"))
    return { ok: false, error: "aborted" };
  if (error instanceof Error && error.message === "range starts beyond end of file")
    return { ok: false, error: error.message };
  if (error instanceof Error && error.message === "file exceeds signature read limit")
    return { ok: false, error: error.message };
  return { ok: false, error: "read failed" };
}
