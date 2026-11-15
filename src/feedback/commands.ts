import { createHash } from "node:crypto";

export const CONTROL_COMMANDS = ["review", "ultrareview", "ignore", "fix"] as const;
export const COMMANDS = [...CONTROL_COMMANDS, "question"] as const;
export type RevuCommand = (typeof COMMANDS)[number];
export type QuestionError = "empty" | "too-long";
export const COMMAND_BODY_LIMIT = 8_192;
export const COMMAND_QUESTION_MAX = 2_000;
export const COMMAND_QUESTION_BYTE_LIMIT = 8_000;

export type ParsedCommand =
  | { command: (typeof CONTROL_COMMANDS)[number]; digest: string }
  | { command: "question"; digest: string; question: string; question_error?: never }
  | { command: "question"; digest: string; question?: never; question_error: QuestionError };

/** Excludes every command-like @revu review-thread reply before feedback trust/classification. */
export function isCommandReply(body: string): boolean {
  const line = body.split(/\r?\n/).find((value) => value.trim() !== "");
  return /^\s*@revu\b(?!\s+(?:ignore|learn|scope)\s*:)/i.test(line ?? "");
}

/** Deterministic recognition only: authorization always precedes receipt/reply effects. */
export function parseCommand(body: string): ParsedCommand | undefined {
  const line = body.split(/\r?\n/).find((value) => value.trim() !== "");
  if (line === undefined) return undefined;
  const bytes = new TextEncoder().encode(body).length;
  // Preserve the original control grammar, including ignoring subsequent lines.
  const control = line.match(/^@revu[ \t]+(review|ultrareview|ignore|fix)[ \t]*$/i);
  if (control) {
    if (bytes > COMMAND_BODY_LIMIT) return undefined;
    return {
      command: control[1]?.toLowerCase() as (typeof CONTROL_COMMANDS)[number],
      digest: commandDigest(body),
    };
  }
  const addressed = line.match(/^@revu[ \t]+(.*)$/i);
  if (!addressed?.[1]?.trim()) return undefined;
  const remainder = body.slice(body.indexOf(line) + "@revu".length).trim();
  const word = /^\S+/.exec(remainder)?.[0]?.toLowerCase();
  if (!word || CONTROL_COMMANDS.some((command) => command === word)) return undefined;
  const explicit = word === "ask";
  const question = explicit ? remainder.slice(3).trim() : remainder;
  // Unknown one-word commands (especially typos) must not spend tokens.
  if (!explicit && !/\S\s+\S/.test(question)) return undefined;
  const digest = commandDigest(body);
  if (bytes > COMMAND_BODY_LIMIT || [...question].length > COMMAND_QUESTION_MAX)
    return { command: "question", digest, question_error: "too-long" };
  if (!question) return { command: "question", digest, question_error: "empty" };
  return { command: "question", digest, question };
}

/** Bounded public refusal text; never reflects the question/comment. */
export function questionRefusal(error?: QuestionError | null): string {
  if (error === "empty") return "Usage: @revu ask <question>.";
  if (error === "too-long")
    return "Question must be at most 2,000 Unicode code points (8,192 comment bytes).";
  return "Question text unavailable; use @revu ask <question> in a new comment.";
}

export function commandDigest(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}
