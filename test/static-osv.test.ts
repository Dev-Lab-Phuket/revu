import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type OsvTransport, runOsvLockfileCheck } from "../src/stages/static/osv.ts";
import type { ReviewInput } from "../src/types.ts";

const sha = "a".repeat(40);
const input = (cwd: string, files = ["package-lock.json"], added: number[] = []): ReviewInput => ({
  repo: "owner/repo",
  cwd,
  mode: "branch",
  base_sha: sha,
  head_sha: sha,
  changed_files: files,
  hunks: added.length
    ? [{ file: files[0] ?? "", text: "", new_start: 1, new_lines: added.length, added_lines: added }]
    : [],
});
const lock = (name = "left-pad", version = "1.3.0") =>
  JSON.stringify(
    {
      lockfileVersion: 3,
      packages: {
        "": { name: "x" },
        [`node_modules/${name}`]: {
          name,
          version,
          resolved: `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${version}.tgz`,
        },
      },
    },
    null,
    2,
  );
async function fixture(text = lock()): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-osv-"));
  await writeFile(join(dir, "package-lock.json"), text);
  return dir;
}
function transport(calls: { url: string; init?: RequestInit }[]): OsvTransport {
  return async (url, init) => {
    calls.push(init ? { url: String(url), init } : { url: String(url) });
    return String(url).endsWith("querybatch")
      ? new Response(JSON.stringify({ results: [{ vulns: [{ id: "GHSA-test-1" }] }] }))
      : new Response(JSON.stringify({ id: "GHSA-test-1" }));
  };
}

test("OSV sends only canonical allowlisted tuple and makes stable finding", async () => {
  const dir = await fixture();
  const calls: { url: string; init?: RequestInit }[] = [];
  try {
    const result = await runOsvLockfileCheck(input(dir), ["left-pad"], { transport: transport(calls) });
    expect(result.status).toBe("ok");
    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      queries: [{ package: { ecosystem: "npm", name: "left-pad" }, version: "1.3.0" }],
    });
    expect(result.findings[0]).toMatchObject({
      source: "static",
      kind: "security",
      severity: "medium",
      verdict: "n/a",
      line: 9,
      rule_id: "static:osv:b198fca6d91294f73f878ce09f7782937299f03b56b0786dc53f0cd0e245fa09",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OSV skips empty allowlist without transport and honors shrinkwrap precedence", async () => {
  const dir = await fixture();
  let calls = 0;
  try {
    expect(
      (
        await runOsvLockfileCheck(input(dir), [], {
          transport: async () => {
            calls++;
            throw new Error();
          },
        })
      ).status,
    ).toBe("skipped");
    await writeFile(join(dir, "npm-shrinkwrap.json"), lock());
    expect(
      (
        await runOsvLockfileCheck(input(dir), ["left-pad"], {
          transport: async () => {
            calls++;
            throw new Error();
          },
        })
      ).status,
    ).toBe("skipped");
    expect(calls).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OSV retains validated finding when later detail is malformed", async () => {
  const dir = await fixture();
  try {
    const result = await runOsvLockfileCheck(input(dir), ["left-pad"], {
      transport: async (url) => {
        if (String(url).endsWith("querybatch"))
          return new Response(
            JSON.stringify({ results: [{ vulns: [{ id: "GHSA-good" }, { id: "GHSA-bad" }] }] }),
          );
        return new Response(
          JSON.stringify(String(url).endsWith("GHSA-good") ? { id: "GHSA-good" } : { id: "wrong" }),
        );
      },
    });
    expect(result.status).toBe("failed");
    expect(result.findings).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OSV rejects unsafe selected files without disclosure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-osv-"));
  let calls = 0;
  try {
    await symlink("/etc/hosts", join(dir, "package-lock.json"));
    const result = await runOsvLockfileCheck(input(dir), ["left-pad"], {
      transport: async () => {
        calls++;
        throw new Error();
      },
    });
    expect(result.status).toBe("failed");
    expect(calls).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OSV skips deleted changed lockfiles without incomplete coverage", async () => {
  const dir = await fixture();
  let calls = 0;
  try {
    await rm(join(dir, "package-lock.json"));
    const result = await runOsvLockfileCheck(input(dir), ["left-pad"], {
      transport: async () => {
        calls++;
        throw new Error("deleted lockfile must not query");
      },
    });
    expect(result).toMatchObject({ status: "skipped", detail: "no applicable allowlisted packages" });
    expect(calls).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OSV excludes npm aliases from coverage queries", async () => {
  const text = JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { name: "x", dependencies: { alias: "npm:left-pad@1.3.0" } },
      "node_modules/alias": {
        name: "alias",
        version: "1.3.0",
        resolved: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
      },
    },
  });
  const dir = await fixture(text);
  let calls = 0;
  try {
    const result = await runOsvLockfileCheck(input(dir), ["alias"], {
      transport: async () => {
        calls++;
        throw new Error("npm alias must not query");
      },
    });
    expect(result).toMatchObject({ status: "skipped", detail: "1 coverage exclusions" });
    expect(calls).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OSV keeps the added duplicate as the representative finding", async () => {
  const version = "1.3.0";
  const entry = {
    name: "left-pad",
    version,
    resolved: `https://registry.npmjs.org/left-pad/-/left-pad-${version}.tgz`,
  };
  const text = JSON.stringify(
    {
      lockfileVersion: 3,
      packages: {
        "": { name: "x" },
        "node_modules/left-pad": entry,
        "node_modules/x/node_modules/left-pad": entry,
      },
    },
    null,
    2,
  );
  const addedLine = text.split("\n").findIndex((line, index) => index > 8 && line.includes('"version"')) + 1;
  const dir = await fixture(text);
  const calls: { url: string; init?: RequestInit }[] = [];
  try {
    const result = await runOsvLockfileCheck(input(dir, ["package-lock.json"], [addedLine]), ["left-pad"], {
      transport: transport(calls),
    });
    expect(result.status).toBe("ok");
    expect(JSON.parse(String(calls[0]?.init?.body)).queries).toHaveLength(1);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.line).toBe(addedLine);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OSV retains distinct affected versions sharing one advisory", async () => {
  const versions = ["1.2.0", "1.3.0"];
  const text = JSON.stringify(
    {
      lockfileVersion: 3,
      packages: {
        "": { name: "x" },
        ...Object.fromEntries(
          versions.map((version, index) => [
            `node_modules/dependency-${index}/node_modules/left-pad`,
            {
              name: "left-pad",
              version,
              resolved: `https://registry.npmjs.org/left-pad/-/left-pad-${version}.tgz`,
            },
          ]),
        ),
      },
    },
    null,
    2,
  );
  const lines = text.split("\n");
  const firstLocation = lines.findIndex((line) => line.includes(`"version": "${versions[0]}"`)) + 1;
  const secondLocation = lines.findIndex((line) => line.includes(`"version": "${versions[1]}"`)) + 1;
  const dir = await fixture(text);
  const detailRequests: string[] = [];
  try {
    const result = await runOsvLockfileCheck(
      input(dir, ["package-lock.json"], [firstLocation, secondLocation]),
      ["left-pad"],
      {
        transport: async (url) => {
          if (String(url).endsWith("querybatch"))
            return new Response(
              JSON.stringify({ results: versions.map(() => ({ vulns: [{ id: "GHSA-shared" }] })) }),
            );
          detailRequests.push(String(url));
          return new Response(JSON.stringify({ id: "GHSA-shared" }));
        },
      },
    );
    expect(result.status).toBe("ok");
    expect(detailRequests).toHaveLength(1);
    expect(result.findings.map(({ file, line, rule_id, body }) => ({ file, line, rule_id, body }))).toEqual([
      {
        file: "package-lock.json",
        line: firstLocation,
        rule_id: "static:osv:404ad27e8cdc8f8bfce119f8ba95ac401786571a3a1675cc1b94278027e69988",
        body: "OSV reports a vulnerability for npm package left-pad at version 1.2.0.",
      },
      {
        file: "package-lock.json",
        line: secondLocation,
        rule_id: "static:osv:d10a0cd6214f398c61b3cd9643775de6330fee2800d1b349670a2c0197197bd1",
        body: "OSV reports a vulnerability for npm package left-pad at version 1.3.0.",
      },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OSV preserves late lockfile line mappings across many entries", async () => {
  const names = Array.from({ length: 100 }, (_, index) => `package-${index}`);
  const text = JSON.stringify(
    {
      lockfileVersion: 3,
      packages: Object.fromEntries(
        names.map((name, index) => [
          `node_modules/${name}`,
          {
            name,
            version: `1.0.${index}`,
            resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.${index}.tgz`,
          },
        ]),
      ),
    },
    null,
    2,
  );
  const lastLine = text.split("\n").findIndex((line) => line.includes('"version": "1.0.99"')) + 1;
  const dir = await fixture(text);
  try {
    const result = await runOsvLockfileCheck(input(dir), names, {
      transport: async (url) =>
        String(url).endsWith("querybatch")
          ? new Response(
              JSON.stringify({
                results: names.map((_, index) => ({ vulns: index === 99 ? [{ id: "GHSA-last" }] : [] })),
              }),
            )
          : new Response(JSON.stringify({ id: "GHSA-last" })),
    });
    expect(result).toMatchObject({ status: "ok", findings: [expect.objectContaining({ line: lastLine })] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OSV rejects malformed allowlisted package entries", async () => {
  const text = JSON.stringify({
    lockfileVersion: 3,
    packages: { "": { name: "x" }, "node_modules/left-pad": null },
  });
  const dir = await fixture(text);
  let calls = 0;
  try {
    const result = await runOsvLockfileCheck(input(dir), ["left-pad"], {
      transport: async () => {
        calls++;
        throw new Error("must not query incomplete coverage");
      },
    });
    expect(result).toMatchObject({ status: "failed", detail: "incomplete lockfile coverage" });
    expect(calls).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OSV skips unsupported lockfile v1 with an exclusion count", async () => {
  const dir = await fixture(JSON.stringify({ lockfileVersion: 1 }));
  try {
    const result = await runOsvLockfileCheck(input(dir), ["left-pad"]);
    expect(result).toMatchObject({ status: "skipped", detail: "1 coverage exclusions" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OSV cancels oversized and non-success response bodies", async () => {
  const dir = await fixture();
  const cancelled: boolean[] = [];
  const stream = (bytes: number) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes));
      },
      cancel() {
        cancelled.push(true);
      },
    });
  try {
    const oversized = await runOsvLockfileCheck(input(dir), ["left-pad"], {
      transport: async () => new Response(stream(1024 * 1024 + 1)),
    });
    expect(oversized.status).toBe("failed");
    const failed = await runOsvLockfileCheck(input(dir), ["left-pad"], {
      transport: async () => new Response(stream(1), { status: 500 }),
    });
    expect(failed.status).toBe("failed");
    expect(cancelled).toHaveLength(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OSV releases each response-body abort listener", async () => {
  const dir = await fixture();
  let active = 0;
  let maximum = 0;
  try {
    const result = await runOsvLockfileCheck(input(dir), ["left-pad"], {
      transport: async (_url, init) => {
        const signal = init?.signal;
        if (!signal) throw new Error("missing request signal");
        const add = signal.addEventListener.bind(signal);
        const remove = signal.removeEventListener.bind(signal);
        Object.defineProperties(signal, {
          addEventListener: {
            value(type: string, listener: EventListener | null, options?: boolean | AddEventListenerOptions) {
              if (!listener) return;
              if (type === "abort") maximum = Math.max(maximum, ++active);
              return add(type, listener, options);
            },
          },
          removeEventListener: {
            value(type: string, listener: EventListener | null, options?: boolean | EventListenerOptions) {
              if (!listener) return;
              if (type === "abort") active--;
              return remove(type, listener, options);
            },
          },
        });
        const bytes = new TextEncoder().encode('{"results":[{}]}');
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(bytes.slice(0, 4));
              controller.enqueue(bytes.slice(4, 9));
              controller.enqueue(bytes.slice(9));
              controller.close();
            },
          }),
        );
      },
    });
    expect(result.status).toBe("ok");
    expect(maximum).toBe(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OSV retains valid querybatch siblings when another result is primitive", async () => {
  const packageEntry = (name: string) => ({
    name,
    version: "1.0.0",
    resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`,
  });
  const dir = await fixture(
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "x" },
        "node_modules/a": packageEntry("a"),
        "node_modules/b": packageEntry("b"),
      },
    }),
  );
  try {
    const result = await runOsvLockfileCheck(input(dir), ["a", "b"], {
      transport: async (url) =>
        String(url).endsWith("querybatch")
          ? new Response(JSON.stringify({ results: [7, { vulns: [{ id: "GHSA-good" }] }] }))
          : new Response(JSON.stringify({ id: "GHSA-good" })),
    });
    expect(result.status).toBe("failed");
    expect(result.findings).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OSV chooses the stable first lockfile occurrence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-osv-"));
  const text = lock();
  const calls: { url: string; init?: RequestInit }[] = [];
  try {
    await mkdir(join(dir, "a"));
    await mkdir(join(dir, "b"));
    await writeFile(join(dir, "a/package-lock.json"), text);
    await writeFile(join(dir, "b/package-lock.json"), text);
    const result = await runOsvLockfileCheck(
      input(dir, ["b/package-lock.json", "a/package-lock.json"]),
      ["left-pad"],
      { transport: transport(calls) },
    );
    expect(result.status).toBe("ok");
    expect(JSON.parse(String(calls[0]?.init?.body)).queries).toHaveLength(1);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.file).toBe("a/package-lock.json");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
