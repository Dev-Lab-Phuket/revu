import { describe, expect, test } from "bun:test";
import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { GitHubAppAuth, GitHubAppHttpError, signGitHubAppJwt } from "../src/github-app.ts";
import { buildGithubVcsProvider } from "../src/providers.ts";
import { StateDb } from "../src/state/db.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const wrongPublic = createPublicKey(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey);
const now = Date.parse("2026-01-02T03:04:05.000Z");

function decode(jwt: string) {
  const [header, payload] = jwt.split(".");
  return {
    header: JSON.parse(Buffer.from(header ?? "", "base64url").toString()),
    payload: JSON.parse(Buffer.from(payload ?? "", "base64url").toString()),
  };
}
function verify(jwt: string, key = publicKey) {
  const [header, payload, sig] = jwt.split(".") as [string, string, string];
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${header}.${payload}`);
  verifier.end();
  return verifier.verify(key, Buffer.from(sig, "base64url"));
}
function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status });
}

describe("GitHub App JWT", () => {
  test("signs exact RS256 claims and verifies with matching key", () => {
    const jwt = signGitHubAppJwt(123, pem, () => now);
    expect(verify(jwt)).toBe(true);
    expect(verify(jwt, wrongPublic)).toBe(false);
    expect(decode(jwt)).toEqual({
      header: { alg: "RS256", typ: "JWT" },
      payload: { iss: 123, iat: Math.floor(now / 1000) - 60, exp: Math.floor(now / 1000) + 540 },
    });
  });

  test("rejects invalid signing inputs", () => {
    expect(() => signGitHubAppJwt(0, pem)).toThrow(/invalid GitHub App ID/);
    expect(() => signGitHubAppJwt(1, "not a pem")).toThrow();
  });
});

describe("GitHubAppAuth", () => {
  test("installation 404 exposes typed HTTP metadata without response body or credentials", async () => {
    const auth = new GitHubAppAuth({
      appId: 1,
      readFile: async () => pem,
      fetch: async () => new Response("SENSITIVE", { status: 404 }),
    });
    const error = await auth.resolveInstallation("Owner/Repo").catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(GitHubAppHttpError);
    expect(error).toMatchObject({ method: "GET", path: "/repos/owner/repo/installation", status: 404 });
    expect((error as Error).message).toBe("GitHub App GET /repos/owner/repo/installation failed: HTTP 404");
    expect(JSON.stringify(error)).not.toMatch(/SENSITIVE|Bearer|PRIVATE KEY/);
  });

  test("uses configured installation override before state or API", async () => {
    const state = await StateDb.open(":memory:");
    const calls: string[] = [];
    try {
      const auth = new GitHubAppAuth({
        appId: 1,
        installations: { "Owner/Repo": 42 },
        state,
        readFile: async () => pem,
        clock: () => now,
        fetch: async (url, init) => {
          calls.push(`${String(init?.method)} ${String(url)}`);
          return json({ token: "tok-42", expires_at: "2026-01-02T04:04:05.000Z" });
        },
      });
      await expect(auth.tokenForRepo("owner/repo")).resolves.toBe("tok-42");
      expect(calls).toEqual(["POST https://api.github.com/app/installations/42/access_tokens"]);
      expect(state.getRepoInstallation("owner/repo")).toBeNull();
    } finally {
      state.close();
    }
  });

  test("discovers installation through API and persists only installation id", async () => {
    const state = await StateDb.open(":memory:");
    const calls: { url: string; method?: string; auth?: string }[] = [];
    try {
      const auth = new GitHubAppAuth({
        appId: 1,
        state,
        readFile: async () => pem,
        clock: () => now,
        fetch: async (url, init) => {
          expect(init?.headers).toBeDefined();
          if (!init?.headers) throw new Error("missing authorization headers");
          calls.push({
            url: String(url),
            ...(init?.method ? { method: init.method } : {}),
            auth: String((init.headers as Record<string, string>).Authorization),
          });
          if (String(url).endsWith("/installation")) return json({ id: 99 });
          return json({ token: "secret-token", expires_at: "2026-01-02T04:04:05.000Z" });
        },
      });
      expect(await auth.tokenForRepo("Owner/Repo")).toBe("secret-token");
      expect(state.getRepoInstallation("owner/repo")).toBe(99);
      expect(calls.map((c) => `${String(c.method)} ${c.url}`)).toEqual([
        "GET https://api.github.com/repos/owner/repo/installation",
        "POST https://api.github.com/app/installations/99/access_tokens",
      ]);
      expect(calls.every((c) => c.auth?.startsWith("Bearer "))).toBe(true);
    } finally {
      state.close();
    }
  });

  test("caches by installation, refreshes near expiry, and coalesces concurrent mints", async () => {
    let clock = now;
    let mints = 0;
    const auth = new GitHubAppAuth({
      appId: 1,
      readFile: async () => pem,
      clock: () => clock,
      fetch: async () => {
        mints++;
        await Promise.resolve();
        return json({ token: `tok-${mints}`, expires_at: new Date(clock + 60 * 60 * 1000).toISOString() });
      },
    });
    expect(await Promise.all([auth.tokenForInstallation(7), auth.tokenForInstallation(7)])).toEqual([
      "tok-1",
      "tok-1",
    ]);
    expect(await auth.tokenForInstallation(7)).toBe("tok-1");
    expect(await auth.tokenForInstallation(8)).toBe("tok-2");
    clock += 56 * 60 * 1000;
    expect(await auth.tokenForInstallation(7)).toBe("tok-3");
    expect(mints).toBe(3);
  });

  test("rejects near-expired minted tokens without caching and recovers", async () => {
    const clock = now;
    let mints = 0;
    const auth = new GitHubAppAuth({
      appId: 1,
      readFile: async () => pem,
      clock: () => clock,
      fetch: async () => {
        mints += 1;
        const ttl = mints === 1 ? 4 * 60 * 1000 : 60 * 60 * 1000;
        return json({ token: `tok-${mints}`, expires_at: new Date(clock + ttl).toISOString() });
      },
    });
    await expect(auth.tokenForInstallation(1)).rejects.toThrow(/expires too soon/);
    expect(await auth.tokenForInstallation(1)).toBe("tok-2");
    expect(await auth.tokenForInstallation(1)).toBe("tok-2");
    expect(mints).toBe(2);
  });

  test("bounds every GitHub App request", async () => {
    let signal: AbortSignal | undefined;
    const auth = new GitHubAppAuth({
      appId: 1,
      readFile: async () => pem,
      clock: () => now,
      fetch: async (_url, init) => {
        signal = init?.signal as AbortSignal;
        return json({ token: "tok", expires_at: "2026-01-02T04:04:05.000Z" });
      },
    });
    await auth.tokenForInstallation(1);
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  test("uses standard headers and bounded app/probe endpoints", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const auth = new GitHubAppAuth({
      appId: 1,
      installations: { "owner/repo": 11 },
      readFile: async () => pem,
      clock: () => now,
      fetch: async (url, init) => {
        seen.push({ url: String(url), headers: init?.headers as Record<string, string> });
        if (String(url).endsWith("/app"))
          return json({
            id: 1,
            slug: "revu",
            name: "Revu",
            owner: { login: "matt" },
            html_url: "https://github.com/apps/revu",
            external_url: "https://revu.dev",
            description: "reviews",
          });
        if (String(url).endsWith("/access_tokens"))
          return json({ token: "tok", expires_at: "2026-01-02T04:04:05.000Z" });
        return json({ full_name: "owner/repo", private: true });
      },
    });
    expect(await auth.appIdentity()).toEqual({
      id: 1,
      slug: "revu",
      name: "Revu",
      owner_login: "matt",
      html_url: "https://github.com/apps/revu",
      external_url: "https://revu.dev",
      description: "reviews",
    });
    await auth.appIdentity();
    expect(await auth.repoReadProbe("owner", "repo")).toEqual({ full_name: "owner/repo", private: true });
    expect(seen.map((s) => s.url)).toEqual([
      "https://api.github.com/app",
      "https://api.github.com/app/installations/11/access_tokens",
      "https://api.github.com/repos/owner/repo",
    ]);
    for (const call of seen)
      expect(call.headers).toMatchObject({
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2026-03-10",
      });
  });

  test("fails clearly on malformed responses without leaking tokens or pem", async () => {
    const auth = new GitHubAppAuth({
      appId: 1,
      readFile: async () => pem,
      fetch: async () => json({ token: "secret-token", expires_at: "nope" }),
    });
    await expect(auth.tokenForInstallation(1)).rejects.toThrow(/invalid expiry/);
    await expect(
      new GitHubAppAuth({ appId: 1, readFile: async () => "bad-key" }).appJwt(),
    ).rejects.not.toThrow(/bad-key|BEGIN|PRIVATE|secret-token/);
  });

  test("app provider retries identity after rejected lookup", async () => {
    let calls = 0;
    const auth = {
      async appIdentity() {
        calls += 1;
        if (calls === 1) throw new Error("temporary");
        return { slug: "revu" };
      },
      async tokenForRepo() {
        return "token";
      },
    };
    const provider = buildGithubVcsProvider({ github: { auth: "app", app_id: 1 } } as never, {
      state: {} as never,
      auth: auth as never,
    });
    await expect(provider.currentUser()).rejects.toThrow(/temporary/);
    await expect(provider.currentUser()).resolves.toBe("revu[bot]");
    expect(calls).toBe(2);
  });

  test("app provider retries identity after missing slug", async () => {
    let calls = 0;
    const auth = {
      async appIdentity() {
        calls += 1;
        return calls === 1 ? {} : { slug: "revu" };
      },
      async tokenForRepo() {
        return "token";
      },
    };
    const provider = buildGithubVcsProvider({ github: { auth: "app", app_id: 1 } } as never, {
      state: {} as never,
      auth: auth as never,
    });
    await expect(provider.currentUser()).rejects.toThrow(/missing slug/);
    await expect(provider.currentUser()).resolves.toBe("revu[bot]");
    expect(calls).toBe(2);
  });
});
