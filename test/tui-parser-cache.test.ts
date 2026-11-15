import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TreeSitterClient } from "@opentui/core";
import { ConfigSchema } from "../src/config.ts";
import { ParserCache, queryClosure } from "../src/tui/parser-cache.ts";
import catalog from "../src/tui/parser-catalog.json";
import { filetypeForPath } from "../src/tui/syntax.ts";
import fixture from "./fixtures/tui-go-parser.json";

const wasm = Bun.gunzipSync(Buffer.from(fixture.wasm, "base64"));
function transport(bad = false): typeof fetch {
  return Object.assign(
    async (url: string | URL | Request, options?: RequestInit) => {
      expect(String(url)).toStartWith("https://unpkg.com/tree-sitter-wasm@2.0.4/out/go/");
      expect(options?.redirect).toBe("error");
      return new Response(bad ? "bad" : String(url).endsWith(".wasm") ? wasm : fixture.highlights);
    },
    { preconnect: () => {} },
  ) as typeof fetch;
}

for (const phase of ["headers", "body"] as const) {
  test(`disposal aborts pending parser ${phase} and prevents further work`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "revu-parser-dispose-"));
    const started = Promise.withResolvers<void>();
    let signal: AbortSignal | undefined;
    let requests = 0;
    let registrations = 0;
    const cache = new ParserCache({
      directory,
      timeoutMs: 60_000,
      register: () => {
        registrations++;
      },
      fetch: Object.assign(
        async (_url: unknown, options?: RequestInit) => {
          requests++;
          signal = options?.signal ?? undefined;
          if (phase === "headers") {
            return new Promise<Response>((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
              started.resolve();
            });
          }
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                signal?.addEventListener("abort", () => controller.error(new Error("aborted")), {
                  once: true,
                });
                started.resolve();
              },
            }),
          );
        },
        { preconnect: () => {} },
      ) as typeof fetch,
    });
    try {
      const pending = cache.ensure("go");
      await started.promise;
      cache.dispose();
      cache.dispose();
      expect(signal?.aborted).toBe(true);
      expect(await pending).toBe(false);
      expect(await cache.ensure("go")).toBe(false);
      expect(await cache.ensure("rust")).toBe(false);
      expect(requests).toBe(1);
      expect(registrations).toBe(0);
      expect(await readdir(directory)).toEqual([]);
    } finally {
      cache.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  }, 2000);
}

test("sparse verified Go download coalesces and works offline with actual captures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "revu-parser-test-"));
  const client = new TreeSitterClient({ dataPath: join(directory, "client") });
  let calls = 0;
  try {
    const cache = new ParserCache({
      directory,
      fetch: transport(),
      register: (parser) => {
        calls++;
        client.addFiletypeParser(parser);
      },
    });
    expect(await Promise.all([cache.ensure("go"), cache.ensure("go")])).toEqual([true, true]);
    expect(calls).toBe(1);
    const source = "package main\nfunc main() { println(42) }";
    const result = await client.highlightOnce(source, "go");
    expect(
      result.highlights?.some(([a, b, group]) => source.slice(a, b) === "func" && group === "keyword"),
    ).toBe(true);
    const offline = new ParserCache({ directory, downloads: false, register: () => {} });
    expect(await offline.ensure("go")).toBe(true);
    const files = (await readdir(directory)).filter((name) => name.endsWith(".wasm"));
    await writeFile(join(directory, files[0] ?? "missing"), "tampered");
    const damaged = new ParserCache({
      directory,
      downloads: false,
      register: () => {
        throw new Error("must not register");
      },
    });
    expect(await damaged.ensure("go")).toBe(false);
  } finally {
    await client.destroy();
    await rm(directory, { recursive: true, force: true });
  }
});

test("disabled and corrupt responses fail open without retry storms", async () => {
  const directory = await mkdtemp(join(tmpdir(), "revu-parser-errors-"));
  try {
    let requests = 0;
    const fetcher = Object.assign(
      async () => {
        requests++;
        return new Response("bad");
      },
      { preconnect: () => {} },
    ) as typeof fetch;
    const disabled = new ParserCache({ directory, downloads: false, fetch: fetcher });
    expect(await disabled.ensure("go")).toBe(false);
    expect(requests).toBe(0);
    const excluded = new ParserCache({ directory, fetch: fetcher });
    expect(await excluded.ensure("vue")).toBe(false);
    expect(requests).toBe(0);
    const broken = new ParserCache({ directory, fetch: fetcher });
    expect(await broken.ensure("go")).toBe(false);
    expect(await broken.ensure("go")).toBe(false);
    expect(requests).toBe(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("catalog detection, bounds, inheritance and opt-out", () => {
  expect(Object.keys(catalog.assets)).toHaveLength(105);
  expect(queryClosure("arduino")).toEqual(["c", "cpp", "arduino"]);
  for (const entry of Object.values(catalog.assets)) {
    expect(entry.wasm.integrity).toStartWith("sha256-");
    expect(entry.highlights.integrity).toStartWith("sha256-");
    expect(entry.wasm.path).toStartWith("/out/");
  }
  expect(filetypeForPath("MAIN.GO")).toBe("go");
  expect(filetypeForPath("view.tsx")).toBe("typescriptreact");
  expect(filetypeForPath("Makefile")).toBe("make");
  expect(filetypeForPath("Dockerfile")).toBe("dockerfile");
  expect(filetypeForPath("Gemfile")).toBe("ruby");
  expect(filetypeForPath("unknown.xyzzy")).toBeUndefined();
  expect(filetypeForPath("shader.fs")).toBeUndefined();
  expect(filetypeForPath("view.vue")).toBeUndefined();
  expect(ConfigSchema.parse({ tui: { syntax_downloads: false } }).tui.syntax_downloads).toBe(false);
});

test("oversize and offline transport never register partial assets", async () => {
  for (const oversized of [true, false]) {
    const directory = await mkdtemp(join(tmpdir(), "revu-parser-failure-"));
    try {
      const fetcher = Object.assign(
        async () => {
          if (!oversized) throw new Error("offline");
          return new Response(new Uint8Array(catalog.assets.go.wasm.size + 1));
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const cache = new ParserCache({
        directory,
        fetch: fetcher,
        register: () => {
          throw new Error("unexpected register");
        },
      });
      expect(await cache.ensure("go")).toBe(false);
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("transport timeout aborts and settles as plain fallback", async () => {
  const directory = await mkdtemp(join(tmpdir(), "revu-parser-timeout-"));
  let aborted = false;
  try {
    const fetcher = Object.assign(
      (_url: unknown, options?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        }),
      { preconnect: () => {} },
    ) as typeof fetch;
    const cache = new ParserCache({ directory, fetch: fetcher, timeoutMs: 10 });
    expect(await cache.ensure("go")).toBe(false);
    expect(aborted).toBe(true);
    expect(await readdir(directory)).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
