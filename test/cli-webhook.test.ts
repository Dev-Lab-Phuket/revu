import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sanitizedGitEnv } from "../src/child-env.ts";
import {
  resolveWebhookIdentities,
  runWebhookServe,
  runWebhookStatus,
  startWebhookServe,
  webhookIntentLine,
} from "../src/cli/webhook.ts";
import { WebhookStartupRefusal } from "../src/cli/webhook-options.ts";
import { runWebhookRetry } from "../src/cli/webhook-retry.ts";
import { RepoSchema, loadConfig } from "../src/config.ts";
import { GitHubAppAuth, GitHubAppHttpError } from "../src/github-app.ts";
import { StateDb } from "../src/state/db.ts";
import { decideWebhookIntake } from "../src/webhook/intake.ts";
import { startWebhookServer } from "../src/webhook/server.ts";
import { startWebhookService } from "../src/webhook/service.ts";
import type { WebhookDelivery } from "../src/webhook/types.ts";
import { testChildEnv } from "./helpers/isolation.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

async function cli(args: string[], env: NodeJS.ProcessEnv = {}) {
  const proc = Bun.spawn([process.execPath, "src/cli/index.ts", ...args], {
    cwd: new URL("..", import.meta.url).pathname,
    env: testChildEnv(env),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

test("retry validates arguments, refuses claims and re-arms only terminal delivery", async () => {
  const state = await StateDb.open(":memory:");
  const lines: string[] = [];
  const options = { state, stdout: (line: string) => lines.push(line) };
  const key = { repo: "o/r", pr: 1, comment_id: "123" };
  try {
    expect(await runWebhookRetry("oops", "1", "123", options)).toBe(1);
    expect(lines.pop()).toContain("usage:");
    state.claimPrCommand({
      ...key,
      command: "review",
      actor: "human",
      target_head: "a".repeat(40),
      body_digest: "b".repeat(64),
      created_at: new Date().toISOString(),
      claim_token: "t",
    });
    expect(await runWebhookRetry("o/r", "1", "123", options)).toBe(1);
    expect(lines.pop()).toBe("receipt is in progress");
    state.finishPrCommand({ ...key, claim_token: "t", status: "failed", reply: "failed" });
    state.recordPrCommandReplyAttempt(key);
    state.recordPrCommandDeliveryError({ ...key, stuck: true, error: "check permissions" });
    const status = await runWebhookStatus({ ...options, outputFormat: "json" });
    expect(status.stuck[0]?.reason).toBe("check permissions");
    expect(status.stuck[0]?.fix).toContain("revu webhook retry o/r 1 123");
    expect(await runWebhookRetry("o/r", "1", "123", options)).toBe(0);
    expect(state.getPrCommand(key)?.status).toBe("failed");
    expect(state.getPrCommand(key)?.delivery_attempts).toBe(0);
    expect(state.getPrCommand(key)?.stuck_at).toBeNull();
    expect(state.getPrCommand(key)?.delivery_error).toBeNull();
    expect(state.getPrCommand(key)?.next_delivery_at).toBeNull();
  } finally {
    state.close();
  }
});

test("webhook CLI help exposes serve and status", async () => {
  const result = await cli(["webhook", "--help"]);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("serve");
  expect(result.stdout).toContain("status");
  const serve = await cli(["webhook", "serve", "--help"]);
  expect(serve.code).toBe(0);
  expect(serve.stdout).toContain("--ack-only");
  expect(serve.stdout).toContain("--execute");
});

for (const mode of ["--ack-only", "--execute"]) {
  test(`webhook CLI ${mode} requires App authentication before startup access`, async () => {
    const fixture = await configFixture();
    try {
      await writeFile(join(fixture.dir, "config.toml"), '[github]\nauth = "gh"\n');
      const result = await cli(["--config", join(fixture.dir, "config.toml"), "webhook", "serve", mode]);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('require [github] auth = "app"');
      expect(result.stdout).toBe("");
    } finally {
      await fixture.cleanup();
    }
  });
}

for (const mode of ["ack-only", "execute"] as const) {
  test(`App-authenticated ${mode} checks private secret before state and listener`, async () => {
    const fixture = await configFixture();
    fixture.config.github.auth = "app";
    fixture.config.github.app_id = 1;
    const calls: string[] = [];
    const open = spyOn(StateDb, "open").mockImplementation(async () => {
      calls.push("state");
      throw new Error("state forbidden");
    });
    try {
      await expect(
        startWebhookServe(fixture.config, {
          ...(mode === "ack-only" ? { ackOnly: true } : { execute: true }),
          loadSecret: async () => {
            calls.push("secret");
            throw new Error("secret forbidden");
          },
          resolveIdentities: async () => {
            calls.push("identity");
            throw new Error("identity forbidden");
          },
          startServer: (() => {
            calls.push("listener");
            throw new Error("binding forbidden");
          }) as typeof startWebhookServer,
        }),
      ).rejects.toThrow("secret forbidden");
      expect(calls).toEqual(["secret"]);
    } finally {
      open.mockRestore();
      await fixture.cleanup();
    }
  });

  test(`App-authenticated CLI --${mode} reports readiness refusal with exit 2`, async () => {
    const fixture = await configFixture();
    const statePath = join(fixture.dir, "unopened.db");
    try {
      await writeFile(join(fixture.dir, "config.toml"), '[github]\nauth = "app"\napp_id = 1\n');
      const result = await cli(
        ["--config", join(fixture.dir, "config.toml"), "webhook", "serve", `--${mode}`],
        { REVU_STATE_PATH: statePath },
      );
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("webhook secret_file");
      expect(result.stdout).toBe("");
      expect(existsSync(statePath)).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });
}

for (const mode of ["ack-only", "execute"] as const) {
  test(`active service ${mode} starts and completes the command lifecycle`, async () => {
    const f = await serviceFixture();
    // A free command exercises execute without invoking a real review pipeline.
    f.comment.body = "@revu ignore";
    f.state.admitWebhookDelivery(
      {
        delivery_id: "active",
        ...f.key,
        event: "issue_comment",
        actor: "owner",
        command: "ignore",
        body_digest: "c".repeat(64),
        created_at: f.at,
        received_at: f.at,
      },
      { status: "pending_ack" },
    );
    const service = startWebhookService({
      config: f.config,
      state: f.state,
      owner: "worker",
      repositories: f.repositories,
      mode,
      provider: f.provider,
      clock: f.clock,
      now: () => f.clock.now(),
      deps: { runner: f.runner },
    });
    try {
      await f.clock.advance(10);
      expect(f.state.getWebhookDelivery("active")?.status).toBe("done");
      expect(f.state.getPrCommand(f.key)?.status).toBe(mode === "ack-only" ? "refused" : "completed");
      expect(f.effects).toEqual(["eyes", "reply", mode === "ack-only" ? "confused" : "+1", "delete"]);
      expect(f.state.getPrCommand(f.key)?.acked_at).toBeTruthy();
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeTruthy();
      expect(Boolean(f.state.getPrState(f.pr.repo, f.pr.number)?.ignored_at)).toBe(mode === "execute");
    } finally {
      await service.stop();
      f.state.close();
    }
  });
}

for (const remove of ["skipped", "installed"] as const) {
  test(`filtered active identities retain path binding when ${remove} configuration is removed`, async () => {
    const f = await serviceFixture();
    f.config.repos = [
      RepoSchema.parse({ path: "skipped" }),
      RepoSchema.parse({ path: "installed", post: true }),
    ];
    const installed = { repo: "o/r", installationId: 1, expectedBotLogin: "revu[bot]", path: "installed" };
    f.comment.body = "@revu ignore";
    for (const repo of ["o/skipped", "o/r"]) {
      f.state.admitWebhookDelivery(
        {
          delivery_id: repo,
          ...f.key,
          repo,
          event: "issue_comment",
          actor: "owner",
          command: "ignore",
          body_digest: "c".repeat(64),
          created_at: f.at,
          received_at: f.at,
        },
        { status: "pending_ack" },
      );
    }
    const service = startWebhookService({
      config: f.config,
      state: f.state,
      owner: "worker",
      repositories: [installed],
      mode: "ack-only",
      provider: f.provider,
      clock: f.clock,
      now: () => f.clock.now(),
      deps: { runner: f.runner },
    });
    try {
      expect(f.state.getWebhookDelivery("o/skipped")?.retirement_reason).toBe("unconfigured");
      f.config.repos = f.config.repos.filter((repo) => repo.path !== remove);
      await f.clock.advance(60_010);
      expect(f.state.getWebhookDelivery("o/skipped")?.status).toBe("cancelled");
      expect(f.state.getPrCommand({ ...f.key, repo: "o/skipped" })).toBeNull();
      if (remove === "installed") {
        expect(f.state.getWebhookDelivery("o/r")?.retirement_reason).toBe("unconfigured");
        expect(f.state.getPrCommand(f.key)).toBeNull();
        expect(f.effects).toEqual([]);
      } else {
        expect(f.state.getWebhookDelivery("o/r")?.status).toBe("done");
        expect(f.effects).toEqual(["eyes", "reply", "confused", "delete"]);
      }
    } finally {
      await service.stop();
      f.state.close();
    }
  });
}

test("webhook CLI serve loads selected config and maps startup refusal to exit 2", async () => {
  const fixture = await configFixture();
  try {
    await writeFile(join(fixture.dir, "config.toml"), '[webhook]\nlisten = "0.0.0.0:8787"\n');
    const result = await cli(["--config", join(fixture.dir, "config.toml"), "webhook", "serve"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("loopback only");
    expect(result.stdout).toBe("");
    await writeFile(join(fixture.dir, "config.toml"), "invalid TOML = [");
    const invalid = await cli(["--config", join(fixture.dir, "config.toml"), "webhook", "serve"]);
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).not.toBe("");
  } finally {
    await fixture.cleanup();
  }
});

for (const secretFailure of ["missing", "non-private"]) {
  test(`webhook CLI refuses a ${secretFailure} secret file with exit 2 before opening state or binding`, async () => {
    const fixture = await configFixture();
    try {
      const secretPath = join(fixture.dir, "webhook-secret");
      const statePath = join(fixture.dir, "state.db");
      if (secretFailure === "non-private") {
        await writeFile(secretPath, "SENSITIVE webhook secret");
        await chmod(secretPath, 0o644);
      }
      await writeFile(
        join(fixture.dir, "config.toml"),
        `[webhook]\nsecret_file = ${JSON.stringify(secretPath)}\n`,
      );
      const result = await cli(["--config", join(fixture.dir, "config.toml"), "webhook", "serve"], {
        REVU_STATE_PATH: statePath,
      });
      expect(result.code).toBe(2);
      expect(result.stderr).toBe(
        "webhook secret_file must be a readable, private, non-empty regular file (not a symlink)\n",
      );
      expect(result.stdout).toBe("");
      // State opening precedes App identity resolution and listener binding.
      expect(existsSync(statePath)).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });
}

test("webhook CLI status renders text and JSON from an isolated local store", async () => {
  const fixture = await configFixture();
  try {
    const env = { REVU_STATE_PATH: join(fixture.dir, "state.db") };
    const text = await cli(["webhook", "status"], env);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("observed: 0");
    expect(text.stderr).toBe("");
    const json = await cli(["webhook", "status", "--output-format", "json"], env);
    expect(json.code).toBe(0);
    expect(json.stderr).toBe("");
    const status = JSON.parse(json.stdout);
    expect(status.recent).toEqual([]);
    expect(status.counts.observed).toBe(0);
    expect(Object.values(status.counts).every((count) => count === 0)).toBe(true);
    const invalid = await cli(["webhook", "status", "--output-format", "stream-json"], env);
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain("must be text or json");
    expect(invalid.stdout).toBe("");
  } finally {
    await fixture.cleanup();
  }
});

async function configFixture() {
  const dir = await mkdtemp(join(tmpdir(), "revu-cli-webhook-"));
  const path = join(dir, "config.toml");
  await writeFile(path, "");
  return { dir, config: await loadConfig(path), cleanup: () => rm(dir, { recursive: true, force: true }) };
}
const repositories = [{ repo: "owner/repo", installationId: 7, expectedBotLogin: "revu[bot]" }];

test("status empty store: text/JSON counts, no server or external access", async () => {
  const state = await StateDb.open(":memory:");
  try {
    const lines: string[] = [];
    const text = await runWebhookStatus({ state, stdout: (line) => lines.push(line) });
    const json: string[] = [];
    await runWebhookStatus({ state, outputFormat: "json", stdout: (line) => json.push(line) });
    expect(JSON.parse(json[0] ?? "")).toEqual(text);
    expect(text.recent).toEqual([]);
    expect(Object.values(text.counts).every((n) => n === 0)).toBe(true);
    expect(lines.join("\n")).toContain("observed: 0");
  } finally {
    state.close();
  }
});

test("owned lease heartbeat, refusal, ownership loss, idempotent cleanup", async () => {
  const fixture = await configFixture();
  const state = await StateDb.open(":memory:");
  let heartbeat!: () => void;
  let cleared = 0;
  let stopped = 0;
  let drains = 0;
  const serviceOptions = {
    state,
    repositories,
    loadSecret: async () => "secret",
    stdout: () => {},
    setInterval: (callback: () => void, ms: number) => {
      expect(ms).toBe(60000);
      heartbeat = callback;
      return 1 as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: (() => {
      cleared++;
    }) as typeof clearInterval,
    startServer: (() => ({
      server: {},
      drain: () => {
        drains++;
      },
      stop: async () => {
        stopped++;
      },
    })) as unknown as typeof startWebhookServer,
  };
  try {
    const service = await startWebhookServe(fixture.config, serviceOptions);
    await expect(startWebhookServe(fixture.config, serviceOptions)).rejects.toThrow("lease is active");
    heartbeat();
    expect(service.ownershipLost).toBe(false);
    // Simulate stale-owner takeover with controlled lease time, no sleep.
    expect(
      state.acquireServiceLease({
        name: "webhook-worker",
        owner: "replacement",
        now: "2099-01-01T00:00:00Z",
      }),
    ).toBe(true);
    heartbeat();
    await service.closed;
    await service.stop();
    expect(service.ownershipLost).toBe(true);
    expect(stopped).toBe(1);
    expect(cleared).toBe(1);
    expect(drains).toBeGreaterThan(0);
    expect(state.renewServiceLease({ name: "webhook-worker", owner: "replacement" })).toBe(true);
  } finally {
    state.close();
    await fixture.cleanup();
  }
});

test("running service ownership loss returns exit 1 and preserves replacement lease", async () => {
  const fixture = await configFixture();
  const state = await StateDb.open(":memory:");
  const controller = new AbortController();
  let heartbeat!: () => void;
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let time = Date.parse("2026-10-29T00:00:00Z");
  const drain = spyOn({ drain() {} }, "drain");
  const stop = spyOn({ async stop() {} }, "stop");
  const pending = runWebhookServe(fixture.config, {
    state,
    repositories,
    signal: controller.signal,
    now: () => time,
    loadSecret: async () => "secret",
    stdout: () => {},
    setInterval: (callback) => {
      heartbeat = callback;
      ready();
      return 1 as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: (() => {}) as typeof clearInterval,
    startServer: (() => ({ server: {}, drain, stop })) as unknown as typeof startWebhookServer,
  });
  try {
    await started;
    time += 600_001;
    expect(
      state.acquireServiceLease({
        name: "webhook-worker",
        owner: "replacement",
        now: new Date(time).toISOString(),
      }),
    ).toBe(true);
    heartbeat();
    expect(await pending).toBe(1);
    expect(drain).toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(state.renewServiceLease({ name: "webhook-worker", owner: "replacement" })).toBe(true);
  } finally {
    controller.abort();
    await pending;
    state.close();
    await fixture.cleanup();
  }
});

for (const failure of ["private key missing", "invalid private key", "GET /app rejected", "network failed"]) {
  test(`App identity failure (${failure}) is a sanitized startup refusal and releases lease`, async () => {
    const fixture = await configFixture();
    const state = await StateDb.open(":memory:");
    fixture.config.github.auth = "app";
    fixture.config.github.app_id = 1;
    const identity = spyOn(GitHubAppAuth.prototype, "appIdentity").mockRejectedValue(
      new Error(`SENSITIVE ${failure}`),
    );
    let started = false;
    try {
      const error = await runWebhookServe(fixture.config, {
        state,
        signal: new AbortController().signal,
        loadSecret: async () => "secret",
        startServer: (() => {
          started = true;
          throw new Error("must not bind");
        }) as typeof startWebhookServer,
      }).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(WebhookStartupRefusal);
      expect((error as WebhookStartupRefusal).exitCode).toBe(2);
      expect((error as Error).message).toBe("webhook App identity unavailable");
      expect((error as Error).cause).toBeUndefined();
      expect(identity).toHaveBeenCalledTimes(1);
      expect(started).toBe(false);
      expect(state.acquireServiceLease({ name: "webhook-worker", owner: "next" })).toBe(true);
    } finally {
      identity.mockRestore();
      state.close();
      await fixture.cleanup();
    }
  });
}

test("App identity cancellation preserves the abort reason instead of refusing startup", async () => {
  const fixture = await configFixture();
  const state = await StateDb.open(":memory:");
  const controller = new AbortController();
  fixture.config.github.auth = "app";
  fixture.config.github.app_id = 1;
  let entered!: () => void;
  const resolving = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let reject!: (error: Error) => void;
  const identity = spyOn(GitHubAppAuth.prototype, "appIdentity").mockImplementation(() => {
    entered();
    return new Promise((_, fail) => {
      reject = fail;
    });
  });
  try {
    const pending = resolveWebhookIdentities(fixture.config, state, controller.signal).catch(
      (error: unknown) => error,
    );
    const reason = new Error("cancelled by operator");
    await resolving;
    controller.abort(reason);
    reject(new Error("SENSITIVE provider cancellation"));
    expect(await pending).toBe(reason);
  } finally {
    identity.mockRestore();
    state.close();
    await fixture.cleanup();
  }
});

async function repositoryFixture(parent: string, name: string) {
  const path = join(parent, name);
  await mkdir(path);
  for (const args of [
    ["init", "--quiet"],
    ["remote", "add", "origin", `https://github.com/owner/${name}.git`],
  ]) {
    const proc = Bun.spawn(["git", ...args], {
      cwd: path,
      env: sanitizedGitEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code, stderr).toBe(0);
  }
  return RepoSchema.parse({ path });
}

test("webhook identities ignore inherited GIT_DIR and resolve each configured repository", async () => {
  const fixture = await configFixture();
  const state = await StateDb.open(":memory:");
  const oldGitDir = process.env.GIT_DIR;
  const identity = spyOn(GitHubAppAuth.prototype, "appIdentity").mockResolvedValue({ slug: "revu" });
  const installation = spyOn(GitHubAppAuth.prototype, "resolveInstallation").mockImplementation(
    async (repo) => (repo === "owner/first" ? 7 : 8),
  );
  try {
    fixture.config.github.auth = "app";
    fixture.config.github.app_id = 1;
    fixture.config.repos = [
      await repositoryFixture(fixture.dir, "first"),
      await repositoryFixture(fixture.dir, "second"),
    ];
    const other = await repositoryFixture(fixture.dir, "other");
    process.env.GIT_DIR = join(other.path, ".git");
    expect(await resolveWebhookIdentities(fixture.config, state)).toEqual([
      {
        repo: "owner/first",
        path: join(fixture.dir, "first"),
        installationId: 7,
        expectedBotLogin: "revu[bot]",
      },
      {
        repo: "owner/second",
        path: join(fixture.dir, "second"),
        installationId: 8,
        expectedBotLogin: "revu[bot]",
      },
    ]);
    expect(installation.mock.calls).toEqual([["owner/first"], ["owner/second"]]);
    expect(state.getRepoInstallation("owner/first")).toBe(7);
    expect(state.getRepoInstallation("owner/second")).toBe(8);
    expect(state.getRepoInstallation("owner/other")).toBeNull();
  } finally {
    if (oldGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = oldGitDir;
    identity.mockRestore();
    installation.mockRestore();
    state.close();
    await fixture.cleanup();
  }
});

test("all installation lookups HTTP 404 warn, refuse empty service with exit 2 and release lease", async () => {
  const fixture = await configFixture();
  const state = await StateDb.open(":memory:");
  const identity = spyOn(GitHubAppAuth.prototype, "appIdentity").mockResolvedValue({ slug: "revu" });
  const jwt = spyOn(GitHubAppAuth.prototype, "appJwt").mockResolvedValue("test-jwt");
  const request = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => new Response("SENSITIVE", { status: 404 }), { preconnect: fetch.preconnect }),
  );
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  let started = false;
  try {
    fixture.config.github.auth = "app";
    fixture.config.github.app_id = 1;
    fixture.config.repos = [
      await repositoryFixture(fixture.dir, "first"),
      await repositoryFixture(fixture.dir, "second"),
    ];
    const at = new Date().toISOString();
    const key = { repo: "owner/first", pr: 1, comment_id: "123" };
    state.admitWebhookDelivery(
      {
        delivery_id: "uninstalled",
        ...key,
        event: "issue_comment",
        actor: "owner",
        command: "review",
        body_digest: "b".repeat(64),
        created_at: at,
        received_at: at,
      },
      { status: "pending_ack" },
    );
    const receiptKey = { ...key, comment_id: "124" };
    state.claimPrCommand({
      ...receiptKey,
      command: "review",
      actor: "owner",
      target_head: "a".repeat(40),
      body_digest: "b".repeat(64),
      created_at: at,
      claim_token: "receipt-only",
    });
    expect(state.getWebhookDelivery("uninstalled")?.status).toBe("pending_ack");
    expect(state.getPrCommand(receiptKey)?.status).toBe("claimed");
    expect(state.getCommandWebhook(receiptKey)).toBeNull();
    const error = await runWebhookServe(fixture.config, {
      state,
      signal: new AbortController().signal,
      loadSecret: async () => "secret",
      startServer: (() => {
        started = true;
        throw new Error("must not bind");
      }) as typeof startWebhookServer,
    }).catch((error: unknown) => error);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.map((call) => call[0])).toEqual([
      "https://api.github.com/repos/owner/first/installation",
      "https://api.github.com/repos/owner/second/installation",
    ]);
    expect(error).toBeInstanceOf(WebhookStartupRefusal);
    expect((error as WebhookStartupRefusal).exitCode).toBe(2);
    expect((error as Error).message).toBe(
      "webhook: GitHub App is not installed on any configured repository",
    );
    expect(warning.mock.calls).toEqual([
      ["webhook: skipping owner/first (GitHub App not installed)"],
      ["webhook: skipping owner/second (GitHub App not installed)"],
    ]);
    expect((error as Error).cause).toBeUndefined();
    expect(started).toBe(false);
    expect(state.getRepoInstallation("owner/first")).toBeNull();
    expect(state.getWebhookDelivery("uninstalled")?.retirement_reason).toBe("unconfigured");
    expect(state.getWebhookDelivery("uninstalled")?.status).toBe("cancelled");
    expect(state.getPrCommand(receiptKey)?.retirement_reason).toBe("unconfigured");
    expect(state.getPrCommand(receiptKey)?.status).toBe("failed");
    expect(state.getPrCommand(receiptKey)?.claim_token).toBeNull();
    expect(state.acquireServiceLease({ name: "webhook-worker", owner: "next" })).toBe(true);
  } finally {
    identity.mockRestore();
    jwt.mockRestore();
    request.mockRestore();
    warning.mockRestore();
    state.close();
    await fixture.cleanup();
  }
});

test("404 skips only the uninstalled repository, ignores its intake and refreshes stale cache on restart", async () => {
  const fixture = await configFixture();
  const state = await StateDb.open(":memory:");
  const identity = spyOn(GitHubAppAuth.prototype, "appIdentity").mockResolvedValue({ slug: "revu" });
  const jwt = spyOn(GitHubAppAuth.prototype, "appJwt").mockResolvedValue("test-jwt");
  let installed = false;
  const request = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (url: string | URL | Request) =>
        String(url).includes("/first/") && !installed
          ? new Response("SENSITIVE", { status: 404 })
          : Response.json({ id: String(url).includes("/first/") ? 9 : 8 }),
      { preconnect: fetch.preconnect },
    ),
  );
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  let service: Awaited<ReturnType<typeof startWebhookServe>> | undefined;
  try {
    fixture.config.github.auth = "app";
    fixture.config.github.app_id = 1;
    fixture.config.repos = [
      await repositoryFixture(fixture.dir, "first"),
      await repositoryFixture(fixture.dir, "second"),
    ];
    state.setRepoInstallation("owner/first", 7);
    service = await startWebhookServe(fixture.config, {
      state,
      loadSecret: async () => "secret",
      startServer: (options) => {
        expect(options.repositories).toEqual([
          {
            repo: "owner/second",
            path: join(fixture.dir, "second"),
            installationId: 8,
            expectedBotLogin: "revu[bot]",
          },
        ]);
        expect(
          decideWebhookIntake({
            event: "issue_comment",
            deliveryId: "skipped",
            receivedAt: new Date().toISOString(),
            repositories: options.repositories,
            payload: { action: "created", repository: { full_name: "owner/first" }, installation: { id: 7 } },
          }),
        ).toEqual({ kind: "ignored" });
        return startWebhookServer({ ...options, port: 0 });
      },
    });
    expect(warning.mock.calls).toEqual([["webhook: skipping owner/first (GitHub App not installed)"]]);
    expect(state.getRepoInstallation("owner/first")).toBe(7);
    expect(state.getRepoInstallation("owner/second")).toBe(8);
    await service.stop();
    installed = true;
    const refreshed = await resolveWebhookIdentities(fixture.config, state);
    expect(refreshed.map((repo) => repo.repo)).toEqual(["owner/first", "owner/second"]);
    expect(state.getRepoInstallation("owner/first")).toBe(9);
    expect(request).toHaveBeenCalledTimes(4);
    expect(warning).toHaveBeenCalledTimes(1);
  } finally {
    await service?.stop();
    identity.mockRestore();
    jwt.mockRestore();
    request.mockRestore();
    warning.mockRestore();
    state.close();
    await fixture.cleanup();
  }
});

test("receive-only startup retires skipped repository work and preserves installed repository work", async () => {
  const fixture = await configFixture();
  const state = await StateDb.open(":memory:");
  const identity = spyOn(GitHubAppAuth.prototype, "appIdentity").mockResolvedValue({ slug: "revu" });
  const jwt = spyOn(GitHubAppAuth.prototype, "appJwt").mockResolvedValue("test-jwt");
  const request = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (url: string | URL | Request) =>
        String(url).includes("/first/")
          ? new Response("SENSITIVE", { status: 404 })
          : Response.json({ id: 8 }),
      { preconnect: fetch.preconnect },
    ),
  );
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  const retire = spyOn(state, "retireUnconfiguredWebhookRepositories");
  const time = Date.now();
  const at = new Date(time).toISOString();
  const receiptKey = (repo: string) => ({ repo, pr: 1, comment_id: "124" });
  let service: Awaited<ReturnType<typeof startWebhookServe>> | undefined;
  try {
    fixture.config.github.auth = "app";
    fixture.config.github.app_id = 1;
    fixture.config.repos = [
      await repositoryFixture(fixture.dir, "first"),
      await repositoryFixture(fixture.dir, "second"),
    ];
    for (const repo of ["owner/first", "owner/second"]) {
      state.admitWebhookDelivery(
        {
          delivery_id: repo,
          repo,
          pr: 1,
          comment_id: "123",
          event: "issue_comment",
          actor: "owner",
          command: "review",
          body_digest: "b".repeat(64),
          created_at: at,
          received_at: at,
        },
        { status: "pending_ack" },
      );
      state.claimPrCommand({
        ...receiptKey(repo),
        command: "review",
        actor: "owner",
        target_head: "a".repeat(40),
        body_digest: "b".repeat(64),
        created_at: at,
        claim_token: `claim-${repo}`,
      });
      expect(state.getWebhookDelivery(repo)?.status).toBe("pending_ack");
      expect(state.getPrCommand(receiptKey(repo))?.status).toBe("claimed");
      expect(state.getCommandWebhook(receiptKey(repo))).toBeNull();
    }
    const installedDelivery = state.getWebhookDelivery("owner/second");
    const installedReceipt = state.getPrCommand(receiptKey("owner/second"));
    service = await startWebhookServe(fixture.config, {
      state,
      now: () => time,
      loadSecret: async () => "secret",
      startServer: (options) => {
        expect(options.admissionStatus).toBe("observed");
        expect(options.repositories.map((repo) => repo.repo)).toEqual(["owner/second"]);
        expect(retire).toHaveBeenCalledTimes(1);
        return startWebhookServer({ ...options, port: 0 });
      },
    });
    expect(retire).toHaveBeenCalledWith({
      owner: expect.any(String),
      configuredRepos: ["owner/second"],
      now: at,
    });
    expect(state.getWebhookDelivery("owner/first")?.retirement_reason).toBe("unconfigured");
    expect(state.getWebhookDelivery("owner/first")?.status).toBe("cancelled");
    expect(state.getPrCommand(receiptKey("owner/first"))?.retirement_reason).toBe("unconfigured");
    expect(state.getPrCommand(receiptKey("owner/first"))?.status).toBe("failed");
    expect(state.getPrCommand(receiptKey("owner/first"))?.claim_token).toBeNull();
    expect(state.getWebhookDelivery("owner/second")).toEqual(installedDelivery);
    expect(state.getPrCommand(receiptKey("owner/second"))).toEqual(installedReceipt);
    expect(request).toHaveBeenCalledTimes(2);
    await service.stop();
    await service.closed;
    expect(state.acquireServiceLease({ name: "webhook-worker", owner: "next", now: at })).toBe(true);
  } finally {
    await service?.stop();
    retire.mockRestore();
    identity.mockRestore();
    jwt.mockRestore();
    request.mockRestore();
    warning.mockRestore();
    state.close();
    await fixture.cleanup();
  }
});

for (const failure of [401, 403, 500, "network", "malformed", "message-only-404"] as const) {
  test(`installation lookup ${failure} still refuses startup without a skip warning`, async () => {
    const fixture = await configFixture();
    const state = await StateDb.open(":memory:");
    const identity = spyOn(GitHubAppAuth.prototype, "appIdentity").mockResolvedValue({ slug: "revu" });
    const jwt = spyOn(GitHubAppAuth.prototype, "appJwt").mockResolvedValue("test-jwt");
    const request = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => {
          if (failure === "network") throw new TypeError("SENSITIVE network error");
          if (failure === "message-only-404") throw new Error("HTTP 404");
          return new Response("SENSITIVE", { status: failure === "malformed" ? 200 : failure });
        },
        { preconnect: fetch.preconnect },
      ),
    );
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let started = false;
    try {
      fixture.config.github.auth = "app";
      fixture.config.github.app_id = 1;
      fixture.config.repos = [await repositoryFixture(fixture.dir, "first")];
      const error = await startWebhookServe(fixture.config, {
        state,
        loadSecret: async () => "secret",
        startServer: (() => {
          started = true;
          throw new Error("must not bind");
        }) as typeof startWebhookServer,
      }).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(WebhookStartupRefusal);
      expect((error as WebhookStartupRefusal).exitCode).toBe(2);
      expect((error as Error).message).toBe("webhook App installation unavailable for owner/first");
      expect((error as Error).cause).toBeUndefined();
      expect(started).toBe(false);
      expect(warning).not.toHaveBeenCalled();
      expect(state.acquireServiceLease({ name: "webhook-worker", owner: "next" })).toBe(true);
    } finally {
      identity.mockRestore();
      jwt.mockRestore();
      request.mockRestore();
      warning.mockRestore();
      state.close();
      await fixture.cleanup();
    }
  });
}

for (const mode of ["resolve", "serve"]) {
  test(`installation lookup cancellation stays cancellation (${mode})`, async () => {
    const fixture = await configFixture();
    const state = await StateDb.open(":memory:");
    const controller = new AbortController();
    const identity = spyOn(GitHubAppAuth.prototype, "appIdentity").mockResolvedValue({ slug: "revu" });
    let entered!: () => void;
    const resolving = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let reject!: (error: Error) => void;
    const installation = spyOn(GitHubAppAuth.prototype, "resolveInstallation").mockImplementation(() => {
      entered();
      return new Promise((_, fail) => {
        reject = fail;
      });
    });
    try {
      fixture.config.github.auth = "app";
      fixture.config.github.app_id = 1;
      fixture.config.repos = [await repositoryFixture(fixture.dir, "first")];
      const pending = (
        mode === "resolve"
          ? resolveWebhookIdentities(fixture.config, state, controller.signal)
          : runWebhookServe(fixture.config, {
              state,
              signal: controller.signal,
              loadSecret: async () => "secret",
            })
      ).catch((error: unknown) => error);
      await resolving;
      const reason = new Error("cancelled by operator");
      controller.abort(reason);
      reject(new GitHubAppHttpError("GET", "/repos/owner/first/installation", 404));
      expect(await pending).toBe(mode === "resolve" ? reason : 0);
      expect(state.getRepoInstallation("owner/first")).toBeNull();
      expect(state.acquireServiceLease({ name: "webhook-worker", owner: "next" })).toBe(true);
    } finally {
      identity.mockRestore();
      installation.mockRestore();
      state.close();
      await fixture.cleanup();
    }
  });
}

test("startup failure releases lease and graceful signal returns zero", async () => {
  const fixture = await configFixture();
  const state = await StateDb.open(":memory:");
  try {
    await expect(
      startWebhookServe(fixture.config, {
        state,
        loadSecret: async () => "secret",
        resolveIdentities: async () => {
          throw new Error("identity failed");
        },
      }),
    ).rejects.toThrow("identity failed");
    const controller = new AbortController();
    controller.abort();
    expect(
      await runWebhookServe(fixture.config, {
        state,
        repositories,
        signal: controller.signal,
        loadSecret: async () => "secret",
        startServer: (() => ({
          server: {},
          drain() {},
          stop: async () => {},
        })) as unknown as typeof startWebhookServer,
      }),
    ).toBe(0);
    expect(state.acquireServiceLease({ name: "webhook-worker", owner: "next" })).toBe(true);
  } finally {
    state.close();
    await fixture.cleanup();
  }
});

test("startup takeover during identity resolution never opens intake", async () => {
  const fixture = await configFixture();
  const state = await StateDb.open(":memory:");
  let resolve!: (value: typeof repositories) => void;
  let entered!: () => void;
  const resolving = new Promise<void>((done) => {
    entered = done;
  });
  let started = false;
  let time = Date.parse("2026-10-29T00:00:00Z");
  try {
    const pending = startWebhookServe(fixture.config, {
      state,
      now: () => time,
      loadSecret: async () => "secret",
      resolveIdentities: () => {
        entered();
        return new Promise((done) => {
          resolve = done;
        });
      },
      startServer: (() => {
        started = true;
        throw new Error("must not bind");
      }) as typeof startWebhookServer,
    });
    await resolving;
    time += 600_001;
    expect(
      state.acquireServiceLease({
        name: "webhook-worker",
        owner: "replacement",
        now: new Date(time).toISOString(),
      }),
    ).toBe(true);
    resolve(repositories);
    await expect(pending).rejects.toThrow("ownership lost during startup");
    expect(started).toBe(false);
    expect(state.renewServiceLease({ name: "webhook-worker", owner: "replacement" })).toBe(true);
  } finally {
    state.close();
    await fixture.cleanup();
  }
});

test("signal while identities are pending releases startup lease without binding", async () => {
  const fixture = await configFixture();
  const state = await StateDb.open(":memory:");
  const controller = new AbortController();
  let entered!: () => void;
  const resolving = new Promise<void>((done) => {
    entered = done;
  });
  let resolve!: (value: typeof repositories) => void;
  let observedSignal: AbortSignal | undefined;
  let started = false;
  try {
    const pending = runWebhookServe(fixture.config, {
      state,
      signal: controller.signal,
      loadSecret: async () => "secret",
      resolveIdentities: (_config, _state, signal) => {
        observedSignal = signal;
        entered();
        return new Promise((done) => {
          resolve = done;
        });
      },
      startServer: (() => {
        started = true;
        throw new Error("must not bind");
      }) as typeof startWebhookServer,
    });
    await resolving;
    controller.abort();
    expect(await Promise.race([pending, Bun.sleep(500).then(() => "timeout")])).toBe(0);
    expect(observedSignal?.aborted).toBe(true);
    expect(state.acquireServiceLease({ name: "webhook-worker", owner: "next" })).toBe(true);
    resolve(repositories);
    await Bun.sleep(0);
    expect(started).toBe(false);
  } finally {
    state.close();
    await fixture.cleanup();
  }
});

test("identity resolution kills a stalled Git child on startup cancellation", async () => {
  const fixture = await configFixture();
  const state = await StateDb.open(":memory:");
  const controller = new AbortController();
  fixture.config.github.auth = "app";
  fixture.config.github.app_id = 1;
  fixture.config.repos = [{ path: "." }, { path: "." }] as typeof fixture.config.repos;
  const identity = spyOn(GitHubAppAuth.prototype, "appIdentity").mockResolvedValue({ slug: "revu" });
  const installation = spyOn(GitHubAppAuth.prototype, "resolveInstallation");
  const spawn = Bun.spawn;
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let entered!: () => void;
  const spawned = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const spawning = spyOn(Bun, "spawn").mockImplementation(((_command, options) => {
    child = spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], options);
    entered();
    return child;
  }) as typeof Bun.spawn);
  try {
    const pending = runWebhookServe(fixture.config, {
      state,
      signal: controller.signal,
      loadSecret: async () => "secret",
    });
    await spawned;
    controller.abort();
    expect(await Promise.race([pending, Bun.sleep(500).then(() => "timeout")])).toBe(0);
    expect(await Promise.race([child?.exited, Bun.sleep(500).then(() => "timeout")])).not.toBe("timeout");
    expect(child?.signalCode).toBe("SIGKILL");
    expect(spawning).toHaveBeenCalledTimes(1);
    expect(installation).not.toHaveBeenCalled();
    expect(state.acquireServiceLease({ name: "webhook-worker", owner: "next" })).toBe(true);
  } finally {
    child?.kill("SIGKILL");
    spawning.mockRestore();
    identity.mockRestore();
    installation.mockRestore();
    state.close();
    await fixture.cleanup();
  }
});

test("real streaming intake delivers 503 before the service releases its lease", async () => {
  const fixture = await configFixture();
  const state = await StateDb.open(":memory:");
  const lines: string[] = [];
  let transportStopped = false;
  const release = state.releaseServiceLease.bind(state);
  state.releaseServiceLease = (input) => {
    expect(transportStopped).toBe(true);
    return release(input);
  };
  const service = await startWebhookServe(fixture.config, {
    state,
    repositories,
    loadSecret: async () => "secret",
    stdout: (line) => lines.push(line),
    startServer: (options) => {
      const server = startWebhookServer({ ...options, port: 0 });
      return {
        ...server,
        async stop() {
          await server.stop();
          transportStopped = true;
        },
      };
    },
  });
  const socket = createConnection({ host: "127.0.0.1", port: service.server.server.port ?? 0 });
  socket.on("error", () => {});
  const response = new Promise<string>((resolve, reject) => {
    let received = "";
    socket.on("data", (chunk) => {
      received += chunk.toString();
      if (received.includes("\r\n\r\n") && received.includes('{"outcome":"draining"}')) resolve(received);
    });
    socket.once("error", reject);
    socket.once("close", () => reject(new Error(`connection closed before 503 response: ${received}`)));
  });
  // Attach immediately so a reset during stop is reported as an assertion failure.
  void response.catch(() => {});
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.write(
      "POST /github/webhooks HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 10000\r\n\r\n{",
    );
    // Wait until Bun has dispatched the incomplete request to the real handler.
    const deadline = Date.now() + 1000;
    while (service.server.server.pendingRequests === 0 && Date.now() < deadline) await Bun.sleep(1);
    expect(service.server.server.pendingRequests).toBe(1);
    expect(state.acquireServiceLease({ name: "webhook-worker", owner: "too-early" })).toBe(false);
    const stopping = service.stop();
    expect(await Promise.race([response, Bun.sleep(500).then(() => "timeout")])).toStartWith("HTTP/1.1 503");
    expect(await Promise.race([stopping.then(() => "stopped"), Bun.sleep(500).then(() => "timeout")])).toBe(
      "stopped",
    );
    expect(transportStopped).toBe(true);
    expect(state.acquireServiceLease({ name: "webhook-worker", owner: "next" })).toBe(true);
    expect(state.listWebhookDeliveries()).toEqual([]);
    expect(lines).toEqual([]);
  } finally {
    socket.destroy();
    await service.stop();
    state.close();
    await fixture.cleanup();
  }
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`${signal} drains real HTTP intake before closing the owned database`, async () => {
    const fixture = await configFixture();
    const script = join(fixture.dir, "serve.ts");
    await writeFile(
      script,
      `import { loadConfig } from ${JSON.stringify(new URL("../src/config.ts", import.meta.url).pathname)};
import { runWebhookServe } from ${JSON.stringify(new URL("../src/cli/webhook.ts", import.meta.url).pathname)};
import { startWebhookServer } from ${JSON.stringify(new URL("../src/webhook/server.ts", import.meta.url).pathname)};
import { StateDb } from ${JSON.stringify(new URL("../src/state/db.ts", import.meta.url).pathname)};
const close = StateDb.prototype.close;
StateDb.prototype.close = function () {
  console.log("database closed");
  return close.call(this);
};
const code = await runWebhookServe(await loadConfig(${JSON.stringify(join(fixture.dir, "config.toml"))}), {
  repositories: ${JSON.stringify(repositories)},
  loadSecret: async () => "secret",
  stdout: () => {},
  startServer(options) {
    const service = startWebhookServer({ ...options, port: 0 });
    console.log("port " + service.server.port);
    const watching = setInterval(() => {
      if (service.server.pendingRequests > 0) {
        clearInterval(watching);
        console.log("reading body");
      }
    }, 1);
    return service;
  },
});
console.log("exit " + code);
process.exitCode = code;
`,
    );
    const proc = Bun.spawn([process.execPath, script], {
      env: testChildEnv({ REVU_STATE_PATH: join(fixture.dir, "state.db") }),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
      killSignal: "SIGKILL",
    });
    let output = "";
    const stdout = (async () => {
      for await (const chunk of proc.stdout) output += new TextDecoder().decode(chunk);
    })();
    const stderr = new Response(proc.stderr).text();
    let socket: ReturnType<typeof createConnection> | undefined;
    const waitFor = async (text: string) => {
      const deadline = Date.now() + 2000;
      while (!output.includes(text) && Date.now() < deadline && proc.exitCode === null) await Bun.sleep(1);
      expect(output).toContain(text);
    };
    try {
      await waitFor("port ");
      const port = Number(/port (\d+)/.exec(output)?.[1]);
      socket = createConnection({ host: "127.0.0.1", port });
      const response = new Promise<string>((resolve, reject) => {
        let received = "";
        socket?.on("data", (chunk) => {
          received += chunk.toString();
        });
        socket?.once("end", () => resolve(received));
        socket?.once("error", reject);
      });
      void response.catch(() => {});
      await new Promise<void>((resolve, reject) => {
        socket?.once("connect", resolve);
        socket?.once("error", reject);
      });
      socket.write(
        "POST /github/webhooks HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 10000\r\n\r\n{",
      );
      await waitFor("reading body");
      proc.kill(signal);
      const received = await response;
      expect(received).toStartWith("HTTP/1.1 503");
      expect(received).toContain('{"outcome":"draining"}');
      expect(await proc.exited).toBe(0);
      await stdout;
      expect(await stderr).toBe("");
      expect(output).toContain("database closed");
      expect(output).toContain("exit 0");
      const state = await StateDb.open(join(fixture.dir, "state.db"));
      try {
        expect(state.acquireServiceLease({ name: "webhook-worker", owner: "next" })).toBe(true);
        expect(state.listWebhookDeliveries()).toEqual([]);
      } finally {
        state.close();
      }
    } finally {
      socket?.destroy();
      if (proc.exitCode === null) proc.kill("SIGKILL");
      await proc.exited;
      await stdout;
      await fixture.cleanup();
    }
  });
}

test("command previews use metadata only and never claim execution", () => {
  for (const command of ["review", "ultrareview", "fix", "ignore", "question"] as const) {
    const line = webhookIntentLine({
      repo: "owner/repo",
      pr: 12,
      comment_id: "123",
      command,
      actor: "SENSITIVE",
      last_error: "SENSITIVE",
    } as WebhookDelivery);
    expect(line).toContain("would react eyes");
    expect(line).toContain("owner/repo#12 comment 123");
    expect(line).toContain("receive-only");
    expect(line).not.toContain("SENSITIVE");
    expect(line).not.toContain("not yet wired");
  }
});
