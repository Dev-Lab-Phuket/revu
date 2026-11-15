import { expect, test } from "bun:test";
import { COMMAND_BODY_LIMIT, commandDigest, isCommandReply, parseCommand } from "../src/feedback/commands.ts";
import { authorizeCommand, isTrustedActor } from "../src/feedback/trust.ts";
import type { CollaboratorPermission, PrRef, VcsProvider } from "../src/vcs/provider.ts";

const ref: PrRef = { repo: "owner/repo", number: 1 };

function provider(permissions: Record<string, CollaboratorPermission | undefined>, calls: string[] = []) {
  return {
    async collaboratorPermission(_ref: PrRef, login: string) {
      calls.push(login);
      return permissions[login];
    },
  } as unknown as VcsProvider;
}

function trustInput(permissions: Record<string, CollaboratorPermission | undefined>, calls: string[] = []) {
  return {
    author: "actor",
    prAuthor: "author",
    teachers: new Set(["teacher"]),
    permissions: new Map<string, boolean>(),
    provider: provider(permissions, calls),
    ref,
  };
}

test("command parser accepts only bounded first-line commands", () => {
  const body = "\n@REVU ultrareview\nReason retained as untrusted text.";
  const parsed = parseCommand(body);

  expect(parsed).toEqual({ command: "ultrareview", digest: commandDigest(body) });
});

test("command parser rejects near misses and oversized bodies", () => {
  for (const body of ["@revu review now", "@revu review extra", "text @revu review", "@revu unknown"]) {
    expect(parseCommand(body)).toBeUndefined();
  }
  expect(parseCommand(["@revu review", "x".repeat(COMMAND_BODY_LIMIT)].join("\n"))).toBeUndefined();
  expect(isCommandReply("\n@revu review")).toBe(true);
  for (const body of ["@revu unknown", "@revu review now", "  @REVU fix extra", "\n\t@ReVu bad"])
    expect(isCommandReply(body)).toBe(true);
  expect(isCommandReply("please @revu review")).toBe(false);
  expect(isCommandReply("@revue review")).toBe(false);
});

test("feedback trust permits author, teacher, and write permissions", async () => {
  expect(await isTrustedActor({ ...trustInput({}), author: "author" })).toBe(true);
  expect(await isTrustedActor({ ...trustInput({}), author: "teacher" })).toBe(true);
  expect(await isTrustedActor(trustInput({ actor: "write" }))).toBe(true);
  expect(await isTrustedActor(trustInput({ actor: "maintain" }))).toBe(true);
  expect(await isTrustedActor(trustInput({ actor: "admin" }))).toBe(true);
  expect(await isTrustedActor(trustInput({ actor: "read" }))).toBe(false);
});

test("command trust separates acknowledgements, spend, and unsafe actors", async () => {
  expect(await authorizeCommand({ ...trustInput({}), author: "teacher", command: "fix", self: false })).toBe(
    true,
  );
  expect(
    await authorizeCommand({ ...trustInput({}), author: "teacher", command: "review", self: false }),
  ).toBe(false);
  expect(
    await authorizeCommand({ ...trustInput({}), command: "review", association: "MEMBER", self: false }),
  ).toBe(true);
  expect(await authorizeCommand({ ...trustInput({ actor: "write" }), command: "review", self: false })).toBe(
    true,
  );

  for (const unsafe of [{ self: true }, { authorIsBot: true }, { performedViaGithubApp: true }]) {
    const calls: string[] = [];
    expect(
      await authorizeCommand({
        ...trustInput({ actor: "admin" }, calls),
        command: "fix",
        self: false,
        ...unsafe,
      }),
    ).toBe(false);
    expect(calls).toEqual([]);
  }
});

test("missing permissions retry while definite denials cache", async () => {
  const calls: string[] = [];
  const failures: string[] = [];
  const permissions: Record<string, CollaboratorPermission | undefined> = {};
  const input = trustInput(permissions, calls);
  const trusted = () => isTrustedActor({ ...input, onFailure: (detail) => failures.push(detail) });

  expect(await trusted()).toBe(false);
  expect(await trusted()).toBe(false);
  expect(calls).toEqual(["actor", "actor"]);
  expect(failures).toEqual(["permission missing for actor", "permission missing for actor"]);

  permissions.actor = "read";
  expect(await trusted()).toBe(false);
  expect(await trusted()).toBe(false);
  expect(calls).toEqual(["actor", "actor", "actor"]);
});

test("permission errors fail closed and report a bounded diagnostic", async () => {
  const failures: string[] = [];
  let checks = 0;
  const input = trustInput({});
  input.provider = {
    async collaboratorPermission() {
      checks += 1;
      throw new Error("denied");
    },
  } as unknown as VcsProvider;

  expect(await isTrustedActor({ ...input, onFailure: (detail) => failures.push(detail) })).toBe(false);
  expect(await isTrustedActor({ ...input, onFailure: (detail) => failures.push(detail) })).toBe(false);
  expect(checks).toBe(2);
  expect(failures).toEqual([
    "permission check failed for actor: denied",
    "permission check failed for actor: denied",
  ]);
});
