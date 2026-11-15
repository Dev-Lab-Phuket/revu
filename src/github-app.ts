import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expandPath } from "./path.ts";
import type { StateDb } from "./state/db.ts";

const API = "https://api.github.com";
const VERSION = "2026-03-10";
const REFRESH_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type ReadFile = (path: string, encoding: "utf8") => Promise<string>;
type Clock = () => number;

export interface GitHubAppAuthOptions {
  appId: number;
  privateKeyPath?: string;
  installations?: Record<string, number>;
  state?: StateDb;
  fetch?: Fetch;
  readFile?: ReadFile;
  clock?: Clock;
  apiBase?: string;
}

export interface GitHubAppIdentity {
  id?: number | undefined;
  slug?: string | undefined;
  name?: string | undefined;
  owner_login?: string | undefined;
  html_url?: string | undefined;
  external_url?: string | undefined;
  description?: string | undefined;
}

export interface GitHubAppInstallationPermissions {
  contents?: string | undefined;
  pull_requests?: string | undefined;
  issues?: string | undefined;
}

export class GitHubAppHttpError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly status: number,
  ) {
    super(`GitHub App ${method} ${path} failed: HTTP ${status}`);
    this.name = "GitHubAppHttpError";
  }
}

export class GitHubAppAuth {
  private readonly privateKeyPath: string;
  private readonly installations: Record<string, number>;
  private readonly fetchFn: Fetch;
  private readonly readFileFn: ReadFile;
  private readonly clock: Clock;
  private readonly apiBase: string;
  private readonly tokens = new Map<number, { token: string; expires: number }>();
  private readonly inflight = new Map<number, Promise<string>>();
  private appIdentityValue: Promise<GitHubAppIdentity> | undefined;

  constructor(private readonly options: GitHubAppAuthOptions) {
    if (!Number.isInteger(options.appId) || options.appId <= 0) throw new Error("invalid GitHub App ID");
    this.privateKeyPath = options.privateKeyPath ?? "~/.config/revu/app.pem";
    this.installations = Object.fromEntries(
      Object.entries(options.installations ?? {}).map(([repo, id]) => [repoName(repo), installationId(id)]),
    );
    this.fetchFn = options.fetch ?? fetch;
    this.readFileFn = options.readFile ?? readFile;
    this.clock = options.clock ?? Date.now;
    this.apiBase = options.apiBase ?? API;
  }

  async appJwt(): Promise<string> {
    try {
      return signGitHubAppJwt(
        this.options.appId,
        await this.readFileFn(expandPath(this.privateKeyPath), "utf8"),
        this.clock,
      );
    } catch (error) {
      throw safeError("failed to sign GitHub App JWT", error);
    }
  }

  async appIdentity(): Promise<GitHubAppIdentity> {
    this.appIdentityValue ??= this.fetchAppIdentity().catch((error) => {
      this.appIdentityValue = undefined;
      throw error;
    });
    return this.appIdentityValue;
  }

  private async fetchAppIdentity(): Promise<GitHubAppIdentity> {
    const value = await this.request("GET", "/app", await this.appJwt());
    return defined({
      id: typeof value.id === "number" ? value.id : undefined,
      slug: stringProp(value, "slug"),
      name: stringProp(value, "name"),
      owner_login: objectStringProp(value, "owner", "login"),
      html_url: stringProp(value, "html_url"),
      external_url: stringProp(value, "external_url"),
      description: stringProp(value, "description"),
    });
  }

  async repoReadProbe(
    owner: string,
    repo: string,
  ): Promise<{ full_name?: string | undefined; private?: boolean | undefined }> {
    const full = repoName(`${owner}/${repo}`);
    const token = await this.tokenForRepo(full);
    const value = await this.request(
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      token,
    );
    return defined({
      full_name: stringProp(value, "full_name"),
      private: typeof value.private === "boolean" ? value.private : undefined,
    });
  }

  async tokenForRepo(repo: string): Promise<string> {
    const name = repoName(repo);
    return this.tokenForInstallation(await this.resolveInstallation(name));
  }

  async resolveInstallation(repo: string): Promise<number> {
    const name = repoName(repo);
    const override = this.installations[name];
    if (override) return override;
    const cached = this.options.state?.getRepoInstallation(name);
    if (cached) return cached;
    const [owner, repoNamePart] = name.split("/") as [string, string];
    const value = await this.request(
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoNamePart)}/installation`,
      await this.appJwt(),
    );
    const id = installationId(value.id);
    this.options.state?.setRepoInstallation(name, id);
    return id;
  }

  async installationPermissions(repo: string): Promise<GitHubAppInstallationPermissions> {
    const value = await this.request(
      "GET",
      `/app/installations/${await this.resolveInstallation(repoName(repo))}`,
      await this.appJwt(),
    );
    const permissions = value.permissions;
    if (!permissions || typeof permissions !== "object" || Array.isArray(permissions))
      throw new Error("GitHub App installation response missing permissions");
    return {
      contents: stringProp(permissions as Record<string, unknown>, "contents"),
      pull_requests: stringProp(permissions as Record<string, unknown>, "pull_requests"),
      issues: stringProp(permissions as Record<string, unknown>, "issues"),
    };
  }

  async tokenForInstallation(idValue: number): Promise<string> {
    const id = installationId(idValue);
    const cached = this.tokens.get(id);
    if (cached && cached.expires - this.clock() >= REFRESH_MS) return cached.token;
    const running = this.inflight.get(id);
    if (running) return running;
    const mint = this.mintInstallationToken(id).finally(() => this.inflight.delete(id));
    this.inflight.set(id, mint);
    return mint;
  }

  private async mintInstallationToken(id: number): Promise<string> {
    const value = await this.request("POST", `/app/installations/${id}/access_tokens`, await this.appJwt());
    const token = stringProp(value, "token");
    const expiresAt = stringProp(value, "expires_at");
    if (!token) throw new Error("GitHub App token response missing token");
    const expires = expiresAt ? Date.parse(expiresAt) : Number.NaN;
    if (!Number.isFinite(expires)) throw new Error("GitHub App token response has invalid expiry");
    if (expires - this.clock() < REFRESH_MS) throw new Error("GitHub App token expires too soon");
    this.tokens.set(id, { token, expires });
    return token;
  }

  private async request(method: string, path: string, bearer: string): Promise<Record<string, unknown>> {
    const response = await this.fetchFn(`${this.apiBase}${path}`, {
      method,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${bearer}`,
        "X-GitHub-Api-Version": VERSION,
      },
    });
    if (!response.ok) throw new GitHubAppHttpError(method, path, response.status);
    try {
      const json = await response.json();
      if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("not an object");
      return json as Record<string, unknown>;
    } catch {
      throw new Error(`GitHub App ${method} ${path} returned malformed JSON`);
    }
  }
}

export function signGitHubAppJwt(appId: number, privateKeyPem: string, clock: Clock = Date.now): string {
  if (!Number.isInteger(appId) || appId <= 0) throw new Error("invalid GitHub App ID");
  const now = Math.floor(clock() / 1000);
  const header = b64({ alg: "RS256", typ: "JWT" });
  const payload = b64({ iss: appId, iat: now - 60, exp: now + 540 });
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  signer.end();
  return `${header}.${payload}.${signer.sign(privateKeyPem).toString("base64url")}`;
}

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}
function defined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}
function repoName(value: string): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) throw new Error(`invalid repo: ${value}`);
  return value.toLowerCase();
}
function installationId(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) <= 0)
    throw new Error("invalid GitHub App installation ID");
  return value as number;
}
function stringProp(value: Record<string, unknown>, key: string): string | undefined {
  return typeof value[key] === "string" ? value[key] : undefined;
}
function objectStringProp(value: Record<string, unknown>, key: string, child: string): string | undefined {
  const object = value[key];
  return object && typeof object === "object" && !Array.isArray(object)
    ? stringProp(object as Record<string, unknown>, child)
    : undefined;
}
function safeError(message: string, error: unknown): Error {
  return new Error(`${message}: ${error instanceof Error ? error.name : "unknown error"}`);
}
