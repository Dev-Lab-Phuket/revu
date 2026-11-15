import { type PrRef, type ThreadComment, type VcsProvider, isRevuMarkerBody } from "../vcs/provider.ts";
import type { RevuCommand } from "./commands.ts";

type PermissionInput = {
  author: string;
  permissions: Map<string, boolean>;
  provider: VcsProvider;
  ref: PrRef;
  onFailure?: (detail: string) => void;
};

export function normalizeLogin(value: string): string {
  return value.trim().toLowerCase();
}

export function isRevuAuthored(
  comment: Pick<ThreadComment, "body" | "author">,
  expectedBotLogin?: string,
): boolean {
  return (
    isRevuMarkerBody(comment.body) ||
    (!!expectedBotLogin && normalizeLogin(comment.author) === normalizeLogin(expectedBotLogin))
  );
}

export async function isTrustedActor(
  input: PermissionInput & {
    prAuthor: string;
    teachers: Set<string>;
  },
): Promise<boolean> {
  if (normalizeLogin(input.author) === normalizeLogin(input.prAuthor)) return true;
  return isPrivilegedActor(input);
}

export async function isPrivilegedActor(
  input: PermissionInput & {
    teachers: Set<string>;
  },
): Promise<boolean> {
  if (input.teachers.has(normalizeLogin(input.author))) return true;
  return hasWritePermission(input);
}

export async function isSpendTrustedActor(input: PermissionInput): Promise<boolean> {
  return hasWritePermission(input);
}

export async function authorizeCommand(
  input: PermissionInput & {
    command: RevuCommand;
    association?: string;
    self: boolean;
    authorIsBot?: boolean;
    performedViaGithubApp?: boolean;
    prAuthor: string;
    teachers: Set<string>;
  },
): Promise<boolean> {
  if (input.self || input.authorIsBot || input.performedViaGithubApp) return false;
  if (input.command === "review" || input.command === "ultrareview" || input.command === "question") {
    return (
      ["OWNER", "MEMBER", "COLLABORATOR"].includes(input.association ?? "") || isSpendTrustedActor(input)
    );
  }
  return isTrustedActor(input);
}

async function hasWritePermission(input: PermissionInput): Promise<boolean> {
  const key = normalizeLogin(input.author);
  if (input.permissions.has(key)) return input.permissions.get(key) ?? false;
  try {
    const permission = await input.provider.collaboratorPermission?.(input.ref, input.author);
    if (!permission) {
      input.onFailure?.(`permission missing for ${input.author}`);
      return false;
    }
    const allowed = permission === "write" || permission === "maintain" || permission === "admin";
    input.permissions.set(key, allowed);
    return allowed;
  } catch (error) {
    input.onFailure?.(
      `permission check failed for ${input.author}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}
