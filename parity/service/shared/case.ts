import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ServiceCase {
  args: readonly string[];
  status: number;
  /** Fixture-relative artifacts to capture; absent artifacts are errors. */
  artifacts?: readonly string[];
  /** Explicitly declared literal replacements, applied to text only. */
  normalize?: readonly "sandbox"[];
  events?: readonly string[];
  /** The fixture owns the local endpoint and all synthetic model responses. */
  model?: (request: Request) => Response | Promise<Response>;
  modelRequests?: number;
  setup?: (fixture: { root: string; config: string; modelUrl?: string }) => Promise<void>;
}

export async function captureCase(workspace: string, out: string, spec: ServiceCase) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "revu-service-")));
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    const bin = join(root, "bin");
    const config = join(root, "config.toml");
    const env = {
      PATH: `${bin}:/usr/bin:/bin`, HOME: root, TMPDIR: root,
      XDG_CONFIG_HOME: join(root, "xdg-config"), XDG_STATE_HOME: join(root, "xdg-state"),
      XDG_DATA_HOME: join(root, "xdg-data"), XDG_CACHE_HOME: join(root, "xdg-cache"),
      REVU_STATE_PATH: join(root, "state.db"),
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "", REVU_SERVICE_FIXTURE: root,
    };
    await mkdir(bin);
    for (const name of ["gh", "launchctl"]) {
      const file = join(bin, name);
      await writeFile(file, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$REVU_SERVICE_FIXTURE/${name}.calls"\nexit 97\n`);
      await chmod(file, 0o700);
    }
    let requests = 0;
    const handler = spec.model;
    if (handler) {
      server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
        requests++;
        return handler(request);
      } });
    }
    await writeFile(config, "");
    await spec.setup?.({ root, config, ...(server ? { modelUrl: `http://127.0.0.1:${server.port}/v1` } : {}) });
    const proc = Bun.spawn([process.execPath, join(workspace, "src/cli/index.ts"), "--config", config, ...spec.args], {
      cwd: root, env, stderr: "pipe", stdout: "pipe",
    });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, 15_000);
    let output: { status: number; stdout: string; stderr: string };
    try {
      const [status, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      if (timedOut || status !== spec.status || requests !== (spec.modelRequests ?? 0)) {
        throw new Error(`${out}: exit=${status}, model requests=${requests}\n${stdout}${stderr}`);
      }
      output = { status, stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
    const events = spec.events === undefined ? [] : output.stdout.trim().split(/\n/)
      .filter(Boolean).map(line => JSON.parse(line).type);
    if (JSON.stringify(events) !== JSON.stringify(spec.events ?? [])) throw new Error(`${out}: event sequence changed`);
    const normalize = (text: string) => spec.normalize?.includes("sandbox") ? text.replaceAll(root, "<sandbox>") : text;
    const artifacts: Record<string, string> = {};
    const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
    for (const tool of ["gh", "launchctl"]) {
      const log = `${tool}.calls`;
      if (await Bun.file(join(root, log)).exists() && !spec.artifacts?.includes(log)) {
        throw new Error(`${out}: unexpected ${tool} invocation`);
      }
    }
    for (const artifact of spec.artifacts ?? []) {
      if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(artifact) || artifact.split("/").some(part => part === ".." || part === ".")) {
        throw new Error(`Invalid artifact path: ${artifact}`);
      }
      const actual = await realpath(join(root, artifact));
      if (!actual.startsWith(`${root}/`)) throw new Error(`Artifact escaped fixture: ${artifact}`);
      const contents = await readFile(actual, "utf8");
      if (artifact === "Library/LaunchAgents/com.revu.poll.plist") {
        const runtime = `<string>${xml(await realpath(process.execPath))}</string>` +
          `<string>${xml(await realpath(join(workspace, "src/cli/index.ts")))}</string>`;
        const args = `  <key>ProgramArguments</key>\n  <array>\n    ${runtime}\n`;
        if (!contents.includes(args)) throw new Error("LaunchAgent has unexpected runtime arguments");
        artifacts[artifact] = normalize(contents.replace(runtime, "<string><bun></string><string><entry></string>"));
      } else {
        artifacts[artifact] = normalize(artifact === "launchctl.calls" ? contents.replaceAll(`gui/${process.getuid?.() ?? 0}`, "gui/<uid>") : contents);
      }
    }
    await writeFile(out, JSON.stringify({ args: spec.args, status: output.status,
      stdout: normalize(output.stdout), stderr: normalize(output.stderr), events, artifacts }, null, 2) + "\n");
  } finally {
    server?.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}
