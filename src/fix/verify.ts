import { lstat } from "node:fs/promises";
import { runProcess } from "../runner/process.ts";

const MAX_OUTPUT_BYTES = 1_000_000;

export interface FixVerifyResult {
  status: "passed" | "failed" | "timeout" | "skipped";
  output: string;
}

export interface FixVerifyOptions {
  command: string;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export async function runFixVerify({
  command,
  cwd,
  timeoutMs,
  signal,
}: FixVerifyOptions): Promise<FixVerifyResult> {
  if (typeof command !== "string" || command.trim() === "") return { status: "skipped", output: "" };
  if (hasControl(command)) return failed("invalid verification command");
  const argv = splitCommand(command);
  if (!argv?.length || !argv[0]) return failed("invalid verification command");
  if (typeof cwd !== "string" || cwd === "" || hasControl(cwd) || !(await directoryExists(cwd)))
    return failed("invalid verification working directory");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) return failed("invalid verification timeout");

  const result = await runProcess(argv, {
    cwd,
    timeoutMs,
    maxBytes: MAX_OUTPUT_BYTES,
    ...(signal ? { signal } : {}),
  });
  const output = boundOutput(result.stdout, result.stderr);
  if (result.timedOut) return { status: "timeout", output };
  return { status: result.exitCode === 0 ? "passed" : "failed", output };
}

function splitCommand(command: string): string[] | undefined {
  const argv: string[] = [];
  let part = "";
  let quote: "'" | '"' | undefined;
  let started = false;
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = undefined;
      else part += char;
      started = true;
    } else if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) argv.push(part);
      part = "";
      started = false;
    } else {
      part += char;
      started = true;
    }
  }
  if (quote) return undefined;
  if (started) argv.push(part);
  return argv;
}

async function directoryExists(cwd: string): Promise<boolean> {
  try {
    return (await lstat(cwd)).isDirectory();
  } catch {
    return false;
  }
}

function hasControl(value: string): boolean {
  return [...value].some((char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

function boundOutput(stdout: string, stderr: string): string {
  const output = stdout && stderr ? `${stdout}\n${stderr}` : stdout || stderr;
  const bytes = Buffer.from(output, "utf8");
  return bytes.byteLength <= MAX_OUTPUT_BYTES
    ? output
    : new TextDecoder().decode(bytes.subarray(0, MAX_OUTPUT_BYTES));
}

function failed(output: string): FixVerifyResult {
  return { status: "failed", output };
}
