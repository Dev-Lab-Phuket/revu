import { afterEach, expect, test } from "bun:test";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SKILL_TARGETS, runSkillsCommand, skillRoot } from "../src/cli/skills.ts";

const homes: string[] = [];
const names = ["revu-review", "revu-loop", "revu-feedback"] as const;
async function home() {
  const path = await realpath(await mkdtemp(join(tmpdir(), "revu-skills-")));
  homes.push(path);
  return path;
}
afterEach(async () => {
  for (const path of homes.splice(0)) await rm(path, { recursive: true, force: true });
});
const silent = () => {};
const run = (home: string, action: "install" | "uninstall" = "install", force = false, to = "claude") =>
  runSkillsCommand({ home, action, force, to, stdout: silent });

test("fixed home-wide roots and invalid targets", () => {
  expect(skillRoot("claude", "/home/me")).toBe("/home/me/.claude/skills");
  expect(skillRoot("opencode", "/home/me")).toBe("/home/me/.config/opencode/skills");
  expect(skillRoot("codex", "/home/me")).toBe(skillRoot("universal", "/home/me"));
  expect(() => skillRoot("../other", "/home/me")).toThrow("--to");
  expect(() => skillRoot("claude", "/")).toThrow("root");
});

for (const target of SKILL_TARGETS)
  test(`asset parity, skip and guarded removal: ${target}`, async () => {
    const h = await home();
    const root = skillRoot(target, h);
    await run(h, "install", false, target);
    for (const name of names) {
      const path = join(root, name, "SKILL.md");
      expect(await readFile(path, "utf8")).toBe(
        await readFile(new URL(`../skills/${name}/SKILL.md`, import.meta.url), "utf8"),
      );
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
    }
    const before = await lstat(join(root, names[0], "SKILL.md"));
    await run(h, "install", false, target);
    expect((await lstat(join(root, names[0], "SKILL.md"))).ino).toBe(before.ino);
    await run(h, "uninstall", false, target);
    expect(await readdir(root)).toEqual([]);
    await run(h, "uninstall", false, target);
  });

test("force replaces fixed files only; modified and unmanaged uninstall preserve content", async () => {
  const h = await home();
  const directory = join(skillRoot("claude", h), "revu-review");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "SKILL.md"), "mine");
  await writeFile(join(directory, "notes.txt"), "keep");
  await run(h);
  expect(await readFile(join(directory, "SKILL.md"), "utf8")).toBe("mine");
  await run(h, "uninstall");
  expect(await readFile(join(directory, "SKILL.md"), "utf8")).toBe("mine");
  await run(h, "install", true);
  expect(await readFile(join(directory, "notes.txt"), "utf8")).toBe("keep");
  await writeFile(join(directory, "SKILL.md"), "edited");
  await run(h, "uninstall");
  expect(await readFile(join(directory, "SKILL.md"), "utf8")).toBe("edited");
  await run(h, "install", true);
  await run(h, "uninstall");
  expect(await readdir(directory)).toEqual(["notes.txt"]);
});

test("malformed receipt fails closed before any other skill is installed", async () => {
  const h = await home();
  const root = skillRoot("claude", h);
  const directory = join(root, "revu-feedback");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, ".revu-skill.json"), "{}");
  await expect(run(h, "install", true)).rejects.toThrow("receipt");
  expect(await readdir(root)).toEqual(["revu-feedback"]);
  await expect(run(h, "uninstall")).rejects.toThrow("receipt");
});

for (const kind of ["ancestor", "directory", "file", "receipt", "nonregular", "hardlink"]) {
  test(`unsafe destination rejected before writes: ${kind}`, async () => {
    const h = await home();
    const outside = await home();
    const root = skillRoot("claude", h);
    const directory = join(root, "revu-feedback");
    if (kind === "ancestor") await symlink(outside, join(h, ".claude"));
    else {
      await mkdir(root, { recursive: true });
      if (kind === "directory") await symlink(outside, directory);
      else {
        await mkdir(directory);
        if (kind === "nonregular") await mkdir(join(directory, "SKILL.md"));
        else if (kind === "hardlink") {
          await writeFile(join(outside, "source"), "unchanged");
          await link(join(outside, "source"), join(directory, "SKILL.md"));
        } else await symlink(outside, join(directory, kind === "receipt" ? ".revu-skill.json" : "SKILL.md"));
      }
    }
    await expect(run(h, "install", true)).rejects.toThrow("unsafe");
    await expect(run(h, "uninstall")).rejects.toThrow("unsafe");
    expect(await readdir(outside)).toEqual(kind === "hardlink" ? ["source"] : []);
    if (kind !== "ancestor") expect(await readdir(root)).toEqual(["revu-feedback"]);
  });
}

test("absent uninstall creates no directories and rejects force", async () => {
  const h = await home();
  await run(h, "uninstall");
  expect(await readdir(h)).toEqual([]);
  await expect(run(h, "uninstall", true)).rejects.toThrow("--force");
});

test("CLI requires explicit valid target without loading config; no force uninstall", async () => {
  const h = await home();
  const invoke = async (...args: string[]) => {
    const child = Bun.spawn(
      [process.execPath, "src/cli/index.ts", "--config", join(h, "missing.toml"), "skills", ...args],
      {
        cwd: new URL("..", import.meta.url).pathname,
        env: { ...process.env, HOME: h, XDG_CONFIG_HOME: join(h, "config") },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      code: await child.exited,
      out: await new Response(child.stdout).text(),
      err: await new Response(child.stderr).text(),
    };
  };
  expect((await invoke("install")).code).not.toBe(0);
  expect((await invoke("install", "--to", "nope")).code).not.toBe(0);
  expect((await invoke("uninstall", "--to", "claude", "--force")).code).not.toBe(0);
  const installed = await invoke("install", "--to", "claude");
  expect(installed.code).toBe(0);
  expect(installed.out).toContain("installed");
  expect((await invoke("uninstall", "--to", "claude")).code).toBe(0);
  expect(await readdir(join(h, ".claude", "skills"))).toEqual([]);
});

test("portable skill workflows use public commands and retain authorization boundaries", async () => {
  const texts = await Promise.all(
    names.map((name) => readFile(new URL(`../skills/${name}/SKILL.md`, import.meta.url), "utf8")),
  );
  for (const [i, text] of texts.entries()) {
    expect(text).toStartWith(`---\nname: ${names[i]}`);
    expect(text).toContain("untrusted");
    expect(text).toContain("--force");
  }
  for (const text of texts.slice(0, 2)) {
    for (const contract of [
      "nonzero",
      "invalid JSON",
      "exit_code",
      "partial",
      "nothing_reviewed",
      "cost/run/quota",
      "commit",
      "push",
    ])
      expect(text).toContain(contract);
  }
  expect(texts[1]).toContain("Never exceed 3");
  expect(texts[1]).toContain("no progress");
  expect(texts[2]).toContain("revu feedback <pr> --repo <local-path>");
  expect(texts[2]).toContain("no JSON or dry-run mode");
  expect(texts[2]).not.toContain("feedback --json");
});

test("digest mismatch preserves content and hardlinked receipts fail closed", async () => {
  const h = await home();
  await run(h);
  const directory = join(skillRoot("claude", h), "revu-review");
  const path = join(directory, "SKILL.md");
  const receipt = join(directory, ".revu-skill.json");
  const body = await readFile(path, "utf8");
  const record = JSON.parse(await readFile(receipt, "utf8"));
  record.sha256 = "0".repeat(64);
  await writeFile(receipt, JSON.stringify(record));
  await run(h, "uninstall");
  expect(await readFile(path, "utf8")).toBe(body);
  const outside = await home();
  await link(receipt, join(outside, "receipt"));
  await expect(run(h, "install", true)).rejects.toThrow("unsafe");
  await expect(run(h, "uninstall")).rejects.toThrow("unsafe");
  expect(await readFile(path, "utf8")).toBe(body);
});

test("canonicalizes HOME under a symlinked parent but rejects symlinks inside HOME", async () => {
  const actual = await home();
  const holder = await home();
  await mkdir(join(actual, "user"));
  await symlink(actual, join(holder, "homes"));
  const alias = join(holder, "homes", "user");
  for (const target of SKILL_TARGETS) {
    await run(alias, "install", false, target);
    expect(await readdir(skillRoot(target, join(actual, "user")))).toHaveLength(3);
    await run(alias, "uninstall", false, target);
    expect(await readdir(skillRoot(target, join(actual, "user")))).toEqual([]);
  }
  for (const [target, directory] of [
    ["claude", ".claude"],
    ["opencode", ".config"],
  ] as const) {
    const h = await home();
    const outside = await home();
    await symlink(outside, join(h, directory));
    await expect(run(h, "install", false, target)).rejects.toThrow("unsafe");
    await expect(run(h, "uninstall", false, target)).rejects.toThrow("unsafe");
    expect(await readdir(outside)).toEqual([]);
  }
  await expect(run("/", "install")).rejects.toThrow("root");
  const file = join(holder, "not-home");
  await writeFile(file, "not a directory");
  await expect(run(file)).rejects.toThrow("unsafe skill home");
});
