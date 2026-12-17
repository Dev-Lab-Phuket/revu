import assert from "node:assert/strict";
import { readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { runTuiCommand } from "../../../src/cli/tui.ts";
import { openInEditor, copyFixPrompt } from "../../../src/cli/tui-system-actions.ts";
import { createTuiAskCallbacks } from "../../../src/cli/tui-ask.ts";
import { loadConfig } from "../../../src/config.ts";
import { StateDb } from "../../../src/state/db.ts";
import { listThemes, loadTheme, contrast } from "../../../src/tui/theme.ts";
import { wrapLine } from "../../../src/tui/view.ts";
import { findingsLayout } from "../../../src/tui/findings-layout.ts";
import { parserCachePath } from "../../../src/tui/parser-cache.ts";

const root = resolve(import.meta.dir, "../../..");
const output = process.argv[2];
const statePath = process.env.REVU_STATE_PATH;
assert.ok(output && process.env.XDG_STATE_HOME && statePath === join(process.env.XDG_STATE_HOME, "history.db"));
const scratch = await realpath(process.env.TMPDIR!);
const repo = join(scratch, "repo");
const sample = "export const excerptMarker = 2;\n";
const selected = { id: "selected", source: "correctness", kind: "bug", severity: "high",
  file: "sample.ts", line: 1, title: "Fixture selected finding", body: "Actual finding body",
  confidence: 1, verdict: "real", fingerprint: "a".repeat(40) } as const;

async function run(argv: string[], cwd: string, env = process.env) {
  const child = Bun.spawn(argv, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    const [exit, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { exit, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

const cli = await run([process.execPath, join(root, "src/cli/index.ts"), "tui"], scratch);
assert.equal(cli.exit, 1);
assert.equal(cli.stdout, "");
assert.match(cli.stderr, /revu tui requires a TTY/);

const askAssets = join(root, "parity/pull/ask_offline");
const setup = await run(["/bin/sh", join(askAssets, "fixture.sh"), join(askAssets, "../support"),
  repo, scratch, "normal"], scratch);
assert.equal(setup.exit, 0, setup.stderr);
const requests: Record<string, unknown>[] = [];
const answer = { choices: [{ message: { content: '{"answer":"Pinned answer"}' }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1 } };
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
  requests.push(await request.json() as Record<string, unknown>);
  return Response.json(answer);
} });
const db = await StateDb.open();
try {
  const configPath = join(scratch, "fixture.toml");
  const configText = await readFile(join(root, "parity/local/shared/base.toml"), "utf8");
  await writeFile(configPath, configText.replace("@ENDPOINT@", `http://127.0.0.1:${server.port}/v1`));
  // These assignments are confined to the capture child and its fake tools.
  process.env.PATH = `${scratch}/bin:/usr/bin:/bin`;
  process.env.PULL_FIXTURE = scratch;
  const stamp = "2026-09-06T00:00:00.000Z";
  for (const [id, pr, title] of [["wrong-run", 6, "Wrong finding"], ["selected-run", 7, "Selected finding title"]] as const) {
    db.startRun({ id, repo: "owner/repo", mode: "pr", pr, profile: "quick", started_at: stamp });
    db.appendOutputEvent({ type: "finding.added", ts: stamp, run_id: id,
      finding: { ...selected, id: "shared-finding", file: "source.txt", line: 2, title, body: "Fixture evidence" } });
  }
  const config = await loadConfig(configPath);
  const { ask: askFinding } = createTuiAskCallbacks({ state: db, config, repo });
  const ask = await askFinding({ runId: "selected-run", id: "shared-finding", question: "What changed?" });
  assert.equal(ask.status, "completed", ask.message);
  assert.equal(ask.answer, "Pinned answer");
  assert.deepEqual(requests.map((r) => r.model), ["fixture-model"]);
  assert.match(JSON.stringify(requests[0].messages), /Selected finding title/);
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /Wrong finding/);

  const editor = join(scratch, "bin", "fixture-editor");
  await writeFile(editor, '#!/bin/sh\nprintf "%s\\n" "$@" > "$TMPDIR/edited"\n/bin/cat "$2" > "$TMPDIR/editor-content"\n', { mode: 0o700 });
  await writeFile(join(scratch, "bin", "pbcopy"), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await writeFile(join(scratch, "bin", "xclip"), '#!/bin/sh\n[ "$*" = "-selection clipboard" ] || exit 1\n/bin/cat > "$TMPDIR/copied"\n', { mode: 0o700 });
  await writeFile(join(repo, "sample.ts"), sample);
  await symlink(join(scratch, "tmp/outside.txt"), join(repo, "outside.ts"));
  const edit = (file: string, command = editor, line = 1) =>
    openInEditor({ repo, file, line }, { env: { EDITOR: command } });
  const editorSuccess = await edit("sample.ts");
  assert.deepEqual(editorSuccess, { status: "committed", location: join(repo, "sample.ts") });
  const editorFailures = await Promise.all([edit("../outside.ts"), edit("outside.ts"),
    edit("sample.ts", `${editor} --wait`), edit("sample.ts", editor, 0)]);
  assert.ok(editorFailures.every((receipt) => receipt.status === "failed"));
  const editorArgs = (await readFile(join(scratch, "edited"), "utf8")).replace(repo, "<repo>");
  assert.equal(editorArgs, "+1\n<repo>/sample.ts\n");
  const editorContent = await readFile(join(scratch, "editor-content"), "utf8");
  const sha = "b".repeat(40);
  const copied = await copyFixPrompt({ repo, selection: "selected",
    renderInput: { repo, base: sha, head: sha, findings: [selected] } });
  assert.deepEqual(copied, { status: "committed", location: "clipboard" });
  const prompt = (await readFile(join(scratch, "copied"), "utf8")).replace(repo, "<repo>");
  await rm(join(scratch, "bin", "xclip"));
  await writeFile(join(scratch, "bin", "xclip"), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const fallback = await copyFixPrompt({ repo, selection: "selected", prompt: sample });
  assert.deepEqual(fallback, { status: "committed", location: join(repo, ".revu/fix-prompt.md") });
  assert.equal(await readFile(fallback.location, "utf8"), sample);

  const theme = await loadTheme({ name: "nord", capability: "truecolor", env: {} });
  const names = await listThemes();
  const themePicker = { names, preview: async () => theme, persist: async () => {} };
  const exits = [];
  const stats = { tokens_est: 0, findings_n: 0, chunks_reused: 0,
    task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 } };
  const exitRuns = [];
  for (const status of ["completed", "partial", "failed", "aborted", "running"] as const) {
    const id = `fixture-exit-${status}`;
    db.startRun({ id, repo: "owner/repo", mode: "branch", profile: "quick", started_at: stamp });
    db.appendOutputEvent({ type: "run.started", ts: stamp, run_id: id, repo: "owner/repo", mode: "branch",
      profile: "quick", reason: "fixture", plan: { chunks: 0, reviewers: [], samples: {}, review_runs: 0 } });
    if (status === "completed" || status === "partial") {
      db.appendOutputEvent({ type: "run.completed", ts: stamp, run_id: id, exit_code: 0,
        ...(status === "partial" ? { status } : {}), stats });
    } else if (status !== "running") {
      db.appendOutputEvent({ type: "run.failed", ts: stamp, run_id: id, error: "fixture",
        ...(status === "aborted" ? { status } : {}), stats });
    }
    if (status !== "running") db.finishRun(id, { status, finished_at: stamp, findings_n: 0, tokens_est: 0 });
    const attachStatus: string[] = [];
    const runApp = async () => {};
    const view = { state: db, runId: id, runApp, theme, themePicker };
    const attach = await runTuiCommand({ ...view, attach: true, onAttachStatus: (value) => attachStatus.push(value) });
    const replay = await runTuiCommand(view);
    exits.push({ id, attach, replay, attachStatus });
    exitRuns.push({ id, status, events: db.listOutputEvents(id).map((row) => row.event) });
  }
  const wraps = [
    { text: "界e\u0301👩‍💻", width: 1 }, { text: "界e\u0301\r\n👩‍💻\r", width: 2 },
    { text: "a  b   c", width: 5 }, { text: "one two three\n\nlast", width: 9 },
  ].map(({ text, width }) => ({ text, width, rows: wrapLine({ text }, width).map((row) => row.text) }));
  const layouts = [139, 140, 161].map((cols) => ({ cols, ...findingsLayout(cols, 26, 1) }));
  const cache = relative(process.env.XDG_CACHE_HOME!, parserCachePath());
  assert.match(cache, /^revu\/parsers\/[^/]+$/);
  const themeVector = { names, name: theme.name, colors: { fg: theme.colors.fg, bg: theme.colors.bg },
    contrast: contrast(theme.colors.fg, theme.colors.bg) };
  await writeFile(join(output, "terminal.json"), `${JSON.stringify({
    cli: { ...cli, stderr: cli.stderr.split("\n").find((line) => line.includes("revu tui requires a TTY")) + "\n" },
    editor: { args: editorArgs, content: editorContent, failures: editorFailures },
    clipboard: { prompt, fallback: ".revu/fix-prompt.md" },
    ask: { response: answer, result: { status: ask.status, answer: ask.answer, usage: ask.usage },
      model: requests[0].model, requests: requests.length },
    exits, exitRuns, wraps, layouts, cache, theme: themeVector,
  }, null, 2)}\n`, { flag: "wx" });
} finally {
  db.close();
  server.stop(true);
}
