import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyFixPrompt, openInEditor } from "../src/cli/tui-system-actions.ts";

function spawnWith(...exits: number[]) {
  const calls: Array<{ command: string[]; options: Record<string, string>; input: string }> = [];
  return {
    calls,
    spawn(command: string[], options: Record<string, string>) {
      let input = "";
      calls.push({
        command,
        options,
        get input() {
          return input;
        },
      });
      return {
        exited: Promise.resolve(exits.shift() ?? 1),
        stdin: {
          write: (text: string) => {
            input += text;
          },
          end: () => undefined,
        },
      };
    },
  };
}

async function repo() {
  return mkdtemp(join(tmpdir(), "revu-system-actions-"));
}

test("copies rendered prompt with pbcopy", async () => {
  const process = spawnWith(0);
  const result = await copyFixPrompt(
    {
      repo: await repo(),
      selection: "selected",
      renderInput: { repo: "r", base: "b", head: "h", findings: [] },
    },
    { spawn: process.spawn, render: () => "rendered" },
  );
  expect(result).toEqual({ status: "committed", location: "clipboard" });
  expect(process.calls).toEqual([
    {
      command: ["pbcopy"],
      options: { stdin: "pipe", stdout: "ignore", stderr: "ignore" },
      input: "rendered",
    },
  ]);
});

test("returns a failed receipt when rendering throws", async () => {
  const result = await copyFixPrompt(
    { repo: "/repo", selection: "all", renderInput: { repo: "r", base: "b", head: "h", findings: [] } },
    {
      render: () => {
        throw new Error("render failed");
      },
    },
  );
  expect(result).toEqual({ status: "failed", message: "fix prompt unavailable: render failed" });
});

test("uses xclip after pbcopy fails", async () => {
  const process = spawnWith(1, 0);
  const result = await copyFixPrompt(
    { repo: await repo(), selection: "all", prompt: "prompt" },
    { spawn: process.spawn },
  );
  expect(result).toEqual({ status: "committed", location: "clipboard" });
  expect(process.calls.map((call) => call.command)).toEqual([
    ["pbcopy"],
    ["xclip", "-selection", "clipboard"],
  ]);
});

test("writes safe fallback after clipboard commands fail", async () => {
  const root = await repo();
  try {
    const result = await copyFixPrompt(
      { repo: root, selection: "all", prompt: "prompt" },
      { spawn: spawnWith(1, 1).spawn },
    );
    expect(result).toEqual({
      status: "committed",
      location: join(await realpath(root), ".revu", "fix-prompt.md"),
    });
    expect(await readFile(join(root, ".revu", "fix-prompt.md"), "utf8")).toBe("prompt");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses fallback symlink parent and target escapes", async () => {
  const root = await repo();
  const outside = await repo();
  try {
    await symlink(outside, join(root, ".revu"));
    const parent = await copyFixPrompt(
      { repo: root, selection: "all", prompt: "prompt" },
      { spawn: spawnWith(1, 1).spawn },
    );
    expect(parent.status).toBe("failed");
    await rm(join(root, ".revu"));
    await mkdir(join(root, ".revu"));
    await writeFile(join(outside, "escape.md"), "outside");
    await symlink(join(outside, "escape.md"), join(root, ".revu", "fix-prompt.md"));
    const target = await copyFixPrompt(
      { repo: root, selection: "all", prompt: "prompt" },
      { spawn: spawnWith(1, 1).spawn },
    );
    expect(target.status).toBe("failed");
    expect(await readFile(join(outside, "escape.md"), "utf8")).toBe("outside");
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(outside, { recursive: true, force: true }),
    ]);
  }
});

test("refuses dangling external fix prompt symlink without creating it", async () => {
  const root = await repo();
  const outside = await repo();
  try {
    await mkdir(join(root, ".revu"));
    const dangling = join(outside, "missing.md");
    await symlink(dangling, join(root, ".revu", "fix-prompt.md"));
    const result = await copyFixPrompt(
      { repo: root, selection: "all", prompt: "prompt" },
      { spawn: spawnWith(1, 1).spawn },
    );
    expect(result.status).toBe("failed");
    expect(await readFile(dangling, "utf8").catch(() => undefined)).toBeUndefined();
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(outside, { recursive: true, force: true }),
    ]);
  }
});

test("fails closed when realpath cannot inspect the fallback parent", async () => {
  const root = await repo();
  try {
    const result = await copyFixPrompt(
      { repo: root, selection: "all", prompt: "prompt" },
      {
        spawn: spawnWith(1, 1).spawn,
        realpath: (async (path: string) => {
          if (path.endsWith(".revu")) throw Object.assign(new Error("denied"), { code: "EACCES" });
          return realpath(path);
        }) as never,
      },
    );
    expect(result).toMatchObject({ status: "failed" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fails closed when a missing fallback directory is created as a symlink", async () => {
  const root = await repo();
  const outside = await repo();
  const dir = join(root, ".revu");
  try {
    const result = await copyFixPrompt(
      { repo: root, selection: "all", prompt: "prompt" },
      {
        spawn: spawnWith(1, 1).spawn,
        mkdir: (async (path: string) => {
          await symlink(outside, path);
          throw Object.assign(new Error("exists"), { code: "EEXIST" });
        }) as never,
      },
    );
    expect(result.status).toBe("failed");
    expect((await lstat(dir)).isSymbolicLink()).toBeTrue();
    expect(await readFile(join(outside, "fix-prompt.md"), "utf8").catch(() => undefined)).toBeUndefined();
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(outside, { recursive: true, force: true }),
    ]);
  }
});

test("fails closed when fallback parent is replaced before temp creation", async () => {
  const root = await repo();
  const outside = await repo();
  const dir = join(await realpath(root), ".revu");
  try {
    await mkdir(dir);
    let checks = 0;
    const result = await copyFixPrompt(
      { repo: root, selection: "all", prompt: "prompt" },
      {
        spawn: spawnWith(1, 1).spawn,
        lstat: (async (path: string) => {
          if (path === dir && ++checks === 2) {
            await rm(dir, { recursive: true });
            await symlink(outside, dir);
          }
          return lstat(path);
        }) as never,
      },
    );
    expect(result.status).toBe("failed");
    expect((await lstat(dir)).isSymbolicLink()).toBeTrue();
    expect(await readFile(join(outside, "fix-prompt.md"), "utf8").catch(() => undefined)).toBeUndefined();
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(outside, { recursive: true, force: true }),
    ]);
  }
});

test("keeps prior prompt when atomic temp write is interrupted", async () => {
  const root = await repo();
  const target = join(root, ".revu", "fix-prompt.md");
  try {
    await mkdir(join(root, ".revu"));
    await writeFile(target, "prior");
    const result = await copyFixPrompt(
      { repo: root, selection: "all", prompt: "next" },
      {
        spawn: spawnWith(1, 1).spawn,
        writeFile: (async () => {
          throw new Error("interrupted");
        }) as never,
      },
    );
    expect(result).toMatchObject({ status: "failed" });
    expect(await readFile(target, "utf8")).toBe("prior");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("editor uses fixed argv and rejects injection", async () => {
  const root = await repo();
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "safe.ts"), "ok");
    const process = spawnWith(0);
    const result = await openInEditor(
      { repo: root, file: "src/safe.ts;touch pwned", line: 2 },
      { env: { EDITOR: "vim;touch pwned" }, spawn: process.spawn },
    );
    expect(result.status).toBe("failed");
    expect(process.calls).toEqual([]);
    const valid = await openInEditor(
      { repo: root, file: "src/safe.ts", line: 2 },
      { env: { EDITOR: "vim" }, spawn: process.spawn },
    );
    expect(valid).toEqual({
      status: "committed",
      location: join(await realpath(root), "src", "safe.ts"),
    });
    expect(process.calls[0]).toMatchObject({
      command: ["vim", "+2", join(await realpath(root), "src", "safe.ts")],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("editor rejects nonpositive lines and returns process failure", async () => {
  const root = await repo();
  try {
    await writeFile(join(root, "safe.ts"), "ok");
    expect(
      await openInEditor({ repo: root, file: "safe.ts", line: 0 }, { env: { EDITOR: "vim" } }),
    ).toMatchObject({ status: "failed" });
    const result = await openInEditor(
      { repo: root, file: "safe.ts", line: 1 },
      { env: { EDITOR: "vim" }, spawn: spawnWith(7).spawn },
    );
    expect(result).toEqual({ status: "failed", message: "editor failed: exit 7" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
