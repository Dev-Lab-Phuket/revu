import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { framedDigest } from "./input/pack.ts";
export const CONTEXT7_ORIGIN = "https://context7.com",
  DOCUMENTATION_TIMEOUT_MS = 5_000,
  DOCUMENTATION_BODY_MAX_BYTES = 256 * 1024,
  DOCUMENTATION_EVIDENCE_MAX_BYTES = 12 * 1024,
  DOCUMENTATION_OUTBOUND_MAX_CHARS = 500,
  DOCUMENTATION_REQUEST_BUDGET = 120,
  PACKAGE_LOCK_MAX_BYTES = 2 * 1024 * 1024;
const DOCUMENTATION_REQUEST_POLICY = "context7-request-v2";
const brand: unique symbol = Symbol("PublicPackageReference");
const issuedPackages = new WeakSet<object>();
type PackageMetadata = { name: string; version: string; resolvedUrl: string };
const packageMetadata = new WeakMap<object, PackageMetadata>();
export type PublicPackageReference = Readonly<{ [brand]: true }>;
export type PublicPackageInventory = {
  status: "complete" | "partial" | "unavailable";
  resolve(name: string, version?: string): PublicPackageReference | undefined;
};
export type DocumentationFailureCategory =
  | "disabled"
  | "unauthenticated"
  | "rate_limited"
  | "unavailable"
  | "malformed"
  | "oversized"
  | "timeout"
  | "ambiguous";
export type DocumentationCategory = DocumentationFailureCategory | "ok";
export type DocumentationSpan = {
  field: "title" | "body" | "suggestion" | "reason";
  start: number;
  end: number;
  assertion: string;
  library: string;
  api: string;
  version: string;
};
export type DocumentationCandidate = {
  candidate_id: string;
  digest: string;
  title: string;
  body: string;
  suggestion: string;
  reason: string;
  claim_ids: string[];
  spans: DocumentationSpan[];
};
export type DocumentationClaim = {
  claim_id: string;
  candidate_id: string;
  digest: string;
  assertion: string;
  span: DocumentationSpan;
  package: PublicPackageReference;
  api: string;
};
export type DocumentationLookupRequest = { claim_id: string; package: PublicPackageReference; api: string };
export type DocumentationEvidence = {
  evidence_id: string;
  source_id: string;
  library_id: string;
  version: string;
  excerpt: string;
  content_sha256: string;
  retrieved_at: string;
};
export type DocumentationLookupSuccess = {
  status: "ok";
  library_id: string;
  version: string;
  evidence: readonly [DocumentationEvidence, ...DocumentationEvidence[]];
  links: readonly { claim_id: string; evidence_id: string }[];
  omitted: number;
  unusable: number;
  requests: { attempted: number; deduped: number };
};
export type DocumentationLookupFailure = {
  status: DocumentationFailureCategory;
  requests: { attempted: number; deduped: number };
};
export type DocumentationLookupResult = DocumentationLookupSuccess | DocumentationLookupFailure;
export type DocumentationProvider = {
  lookup(request: DocumentationLookupRequest): Promise<DocumentationLookupResult>;
};
export type DocumentationAssessment =
  | {
      candidate_id: string;
      digest: string;
      claim_id: string;
      disposition: "affirmative";
      evidence_id: string;
      excerpt: string;
    }
  | { candidate_id: string; digest: string; claim_id: string; disposition: "negative" | "unknown" };
export type ExternalAssessment =
  | {
      kind: "external";
      candidate_id: string;
      digest: string;
      claims: readonly DocumentationAssessment[];
      evidence: readonly DocumentationEvidence[];
    }
  | {
      kind: "repository_only" | "unverified";
      candidate_id: string;
      digest: string;
      claims: readonly DocumentationAssessment[];
    };
type Fetch = (input: URL, init: RequestInit) => Promise<Response>;
export type Context7Options = {
  enabled: boolean;
  apiKey?: string;
  fetch?: Fetch;
  clock?: () => Date;
  signal?: AbortSignal;
};
type Library = { id: string; title: string; version: string };
type Reply = { status: "ok"; json: unknown } | { status: DocumentationFailureCategory };
function mintPublicPackage(name: string, version: string, resolvedUrl: string): PublicPackageReference {
  const reference = Object.freeze({ [brand]: true as const });
  issuedPackages.add(reference);
  packageMetadata.set(reference, { name, version, resolvedUrl });
  return reference;
}
function metadata(reference: unknown): PackageMetadata | undefined {
  return reference && typeof reference === "object" && issuedPackages.has(reference)
    ? packageMetadata.get(reference)
    : undefined;
}
export function collectPublicPackageInventory(
  repoRoot: string,
  approvedNames: ReadonlySet<string>,
): PublicPackageInventory {
  const empty = (status: PublicPackageInventory["status"]): PublicPackageInventory => ({
    status,
    resolve: () => undefined,
  });
  let lock: string;
  try {
    const root = realpathSync(repoRoot);
    lock = realpathSync(resolve(root, "package-lock.json"));
    const path = relative(root, lock);
    if (path === "" || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path))
      return empty("unavailable");
    if (!statSync(lock).isFile() || statSync(lock).size > PACKAGE_LOCK_MAX_BYTES) return empty("unavailable");
  } catch {
    return empty("unavailable");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(lock, "utf8"));
  } catch {
    return empty("unavailable");
  }
  if (!parsed || typeof parsed !== "object") return empty("unavailable");
  const manifest = parsed as Record<string, unknown>;
  if ((manifest.lockfileVersion !== 2 && manifest.lockfileVersion !== 3) || !object(manifest.packages)) {
    return empty("unavailable");
  }
  const packages = new Map<string, Map<string, PublicPackageReference>>();
  let partial = false;
  for (const [path, entry] of Object.entries(manifest.packages)) {
    const packageName = lockPackageName(path);
    if (!packageName || !approvedNames.has(packageName) || !object(entry) || entry.link === true) continue;
    const version = entry.version;
    const resolvedUrl = entry.resolved;
    if (!ver(version) || !canonicalTarball(packageName, version, resolvedUrl)) {
      partial = true;
      continue;
    }
    const versions = packages.get(packageName) ?? new Map<string, PublicPackageReference>();
    versions.set(version, versions.get(version) ?? mintPublicPackage(packageName, version, resolvedUrl));
    packages.set(packageName, versions);
  }
  return {
    status: partial ? "partial" : "complete",
    resolve(name, version) {
      const versions = packages.get(name);
      return version ? versions?.get(version) : versions?.size === 1 ? [...versions.values()][0] : undefined;
    },
  };
}
function object(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}
function lockPackageName(path: string): string | undefined {
  const match = /(?:^|\/)node_modules\/([^/]+)$/.exec(path);
  return match && name(match[1]) ? match[1] : undefined;
}
function canonicalTarball(name: string, version: string, resolvedUrl: unknown): resolvedUrl is string {
  return (
    typeof resolvedUrl === "string" &&
    resolvedUrl === `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`
  );
}
export class Context7DocumentationProvider implements DocumentationProvider {
  private fetcher: Fetch;
  private clock: () => Date;
  private readonly controller = new AbortController();
  private readonly pending = new Map<string, Promise<DocumentationLookupResult>>();
  private active = 0;
  private reserved = 0;
  private waiters: (() => void)[] = [];
  constructor(private options: Context7Options) {
    this.fetcher = options.fetch ?? globalThis.fetch;
    this.clock = options.clock ?? (() => new Date());
    options.signal?.addEventListener("abort", () => this.controller.abort(), { once: true });
    if (options.signal?.aborted) this.controller.abort();
  }
  lookup(request: DocumentationLookupRequest): Promise<DocumentationLookupResult> {
    const packageInfo = valid(request);
    if (!packageInfo) return Promise.resolve(this.fail("unavailable", 0));
    if (!this.options.enabled) return Promise.resolve(this.fail("disabled", 0));
    if (!this.options.apiKey) return Promise.resolve(this.fail("unauthenticated", 0));
    if (this.controller.signal.aborted) return Promise.resolve(this.fail("timeout", 0));
    const query = `API reference for ${request.api}`;
    if (query.length > DOCUMENTATION_OUTBOUND_MAX_CHARS) return Promise.resolve(this.fail("unavailable", 0));
    const key = framedDigest("context7-request", [
      Buffer.from(packageInfo.name),
      Buffer.from(packageInfo.version),
      Buffer.from(DOCUMENTATION_REQUEST_POLICY),
      Buffer.from(query),
    ]);
    const old = this.pending.get(key);
    if (old) return old.then((x) => link(x, request.claim_id, true));
    if (this.reserved + 2 > DOCUMENTATION_REQUEST_BUDGET) return Promise.resolve(this.fail("unavailable", 0));
    this.reserved += 2;
    const run = this.run(packageInfo, query).catch(() => this.fail("unavailable", 0));
    this.pending.set(key, run);
    void run.then((result) => {
      if (result.status !== "ok" && this.pending.get(key) === run) this.pending.delete(key);
    });
    return run.then((x) => link(x, request.claim_id, false));
  }
  private async run(packageInfo: PackageMetadata, query: string): Promise<DocumentationLookupResult> {
    const retrieval = { attempts: 0 };
    const a = await this.request("/api/v2/libs/search", { libraryName: packageInfo.name }, retrieval);
    if (a.status !== "ok") return this.fail(a.status, retrieval.attempts);
    const l = library(a.json, packageInfo);
    if (l.status !== "ok") return this.fail(l.status, retrieval.attempts);
    const b = await this.request(
      "/api/v2/context",
      {
        libraryId: `${l.value.id}/${l.value.version}`,
        query,
        type: "json",
      },
      retrieval,
    );
    if (b.status !== "ok") return this.fail(b.status, retrieval.attempts);
    const evidence: DocumentationEvidence[] = [];
    const seen = new Set<string>();
    const retained = new Set<string>();
    let omitted = 0;
    let unusable = 0;
    let bytes = 0;
    for (const snippet of context(b.json)) {
      const sourceId = typeof snippet.source === "string" ? source(snippet.source) : undefined;
      if (!sourceId || typeof snippet.content !== "string" || !snippet.content) {
        unusable++;
        continue;
      }
      const sanitized = sanitize(snippet.content, this.options.apiKey, DOCUMENTATION_BODY_MAX_BYTES);
      if (!sanitized) {
        unusable++;
        continue;
      }
      const identity = framedDigest("context7-snippet", [Buffer.from(sourceId), Buffer.from(sanitized)]);
      if (seen.has(identity)) {
        omitted++;
        continue;
      }
      seen.add(identity);
      if (evidence.length === 3 || bytes === DOCUMENTATION_EVIDENCE_MAX_BYTES) {
        omitted++;
        continue;
      }
      const excerpt = sanitize(sanitized, undefined, DOCUMENTATION_EVIDENCE_MAX_BYTES - bytes);
      if (!excerpt) {
        unusable++;
        continue;
      }
      const retainedIdentity = framedDigest("context7-snippet", [
        Buffer.from(sourceId),
        Buffer.from(excerpt),
      ]);
      if (retained.has(retainedIdentity)) {
        omitted++;
        continue;
      }
      retained.add(retainedIdentity);
      bytes += Buffer.byteLength(excerpt);
      const sourceHash = framedDigest("context7-source", [
        Buffer.from(sourceId),
        Buffer.from(l.value.id),
        Buffer.from(l.value.version),
      ]);
      const hash = framedDigest("context7-content", [
        Buffer.from(l.value.id),
        Buffer.from(l.value.version),
        Buffer.from(excerpt),
      ]);
      evidence.push({
        evidence_id: framedDigest("context7-evidence", [Buffer.from(sourceHash), Buffer.from(hash)]),
        source_id: sourceHash,
        library_id: l.value.id,
        version: l.value.version,
        excerpt,
        content_sha256: hash,
        retrieved_at: this.clock().toISOString(),
      });
    }
    if (evidence.length === 0) return this.fail("malformed", retrieval.attempts);
    return {
      status: "ok",
      library_id: l.value.id,
      version: l.value.version,
      evidence: evidence as [DocumentationEvidence, ...DocumentationEvidence[]],
      links: [],
      omitted,
      unusable,
      requests: { attempted: retrieval.attempts, deduped: 0 },
    };
  }
  private async request(
    path: string,
    q: Record<string, string>,
    retrieval: { attempts: number },
  ): Promise<Reply> {
    const signal = this.controller.signal;
    if (signal.aborted || !(await this.acquire())) return { status: "timeout" };
    const controller = new AbortController();
    const abort = () => controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let response: Response | undefined;
    try {
      signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(abort, DOCUMENTATION_TIMEOUT_MS);
      if (signal.aborted || controller.signal.aborted) return { status: "timeout" };
      const url = new URL(path, CONTEXT7_ORIGIN);
      for (const [key, value] of Object.entries(q)) {
        if (value.length > DOCUMENTATION_OUTBOUND_MAX_CHARS) return { status: "unavailable" };
        url.searchParams.set(key, value);
      }
      const received = await abortRace(
        Promise.resolve().then(() => {
          if (signal.aborted || controller.signal.aborted) throw new DOMException("", "AbortError");
          retrieval.attempts++;
          return this.fetcher(url, {
            headers: { accept: "application/json", authorization: `Bearer ${this.options.apiKey}` },
            redirect: "error",
            signal: controller.signal,
          });
        }),
        controller.signal,
        (late) => void settle(late.body?.cancel()),
      );
      response = received;
      if (controller.signal.aborted) return { status: "timeout" };
      if (received.status === 401 || received.status === 403) return { status: "unauthenticated" };
      if (received.status === 429) return { status: "rate_limited" };
      if (!received.ok) return { status: "unavailable" };
      try {
        return {
          status: "ok",
          json: JSON.parse(await abortRace(body(received, controller.signal), controller.signal)),
        };
      } catch (error) {
        return {
          status: error instanceof Big ? "oversized" : controller.signal.aborted ? "timeout" : "malformed",
        };
      }
    } catch {
      return { status: controller.signal.aborted ? "timeout" : "unavailable" };
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      controller.abort();
      await settle(response?.body?.cancel());
      this.release();
    }
  }
  private async acquire(): Promise<boolean> {
    if (this.controller.signal.aborted) return false;
    if (this.active < 2) {
      this.active++;
      return true;
    }
    return await new Promise((done) => {
      const cancel = () => {
        const index = this.waiters.indexOf(grant);
        if (index >= 0) this.waiters.splice(index, 1);
        done(false);
      };
      const grant = () => {
        this.controller.signal.removeEventListener("abort", cancel);
        if (this.controller.signal.aborted) return done(false);
        this.active++;
        done(true);
      };
      this.controller.signal.addEventListener("abort", cancel, { once: true });
      this.waiters.push(grant);
    });
  }
  private release() {
    this.active--;
    while (this.active < 2 && this.waiters.length) this.waiters.shift()?.();
  }
  private fail(status: DocumentationFailureCategory, attempted: number): DocumentationLookupFailure {
    return { status, requests: { attempted, deduped: 0 } };
  }
}

export async function probeContext7(options: Context7Options): Promise<DocumentationLookupResult> {
  return new Context7DocumentationProvider(options).lookup({
    claim_id: "doctor-documentation-probe",
    package: mintPublicPackage("react", "19.0.0", "https://registry.npmjs.org/react/-/react-19.0.0.tgz"),
    api: "probe",
  });
}
function link(x: DocumentationLookupResult, id: string, deduped: boolean): DocumentationLookupResult {
  return x.status === "ok"
    ? {
        ...x,
        links: x.evidence.map((e) => ({ claim_id: id, evidence_id: e.evidence_id })),
        requests: { attempted: deduped ? 0 : x.requests.attempted, deduped: +deduped },
      }
    : { ...x, requests: { attempted: deduped ? 0 : x.requests.attempted, deduped: +deduped } };
}
function valid(x: DocumentationLookupRequest): PackageMetadata | undefined {
  if (!x || typeof x.claim_id !== "string" || x.claim_id.length > 500 || !api(x.api)) return;
  return metadata(x.package);
}
function name(x: unknown): x is string {
  return typeof x === "string" && /^[a-z0-9][a-z0-9._-]{0,213}$/.test(x);
}
function ver(x: unknown): x is string {
  return (
    typeof x === "string" && /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/.test(x) && x.length <= 100
  );
}
function api(x: unknown): x is string {
  return (
    typeof x === "string" &&
    x.length > 0 &&
    x.length <= 500 &&
    /^[A-Za-z_$][A-Za-z0-9_$]*(?:[.#][A-Za-z_$][A-Za-z0-9_$]*)*$/.test(x)
  );
}
function printableAscii(x: string): boolean {
  return [...x].every((character) => character >= " " && character <= "~");
}
function baseId(x: unknown): string | undefined {
  if (typeof x !== "string" || x.length === 0 || x.length > 500 || !printableAscii(x)) return;
  if (/[\\?#\s]/.test(x)) return;
  const parts = x.split("/");
  const source = parts[1];
  const segment = parts[2];
  if (parts.length !== 3 || parts[0] !== "" || (source !== "npm" && source !== "packages") || !segment)
    return;
  let packageName: string;
  try {
    packageName = decodeURIComponent(segment);
  } catch {
    return;
  }
  if (packageName === "." || packageName === ".." || !name(packageName)) return;
  return `/${source}/${packageName}`;
}
function library(
  j: unknown,
  p: PackageMetadata,
): { status: "ok"; value: Library } | { status: DocumentationFailureCategory } {
  if (!object(j) || !Array.isArray(j.results)) return { status: "malformed" };
  const matches: Library[] = [];
  for (const raw of j.results) {
    if (
      !object(raw) ||
      typeof raw.id !== "string" ||
      typeof raw.title !== "string" ||
      typeof raw.state !== "string" ||
      !Array.isArray(raw.versions) ||
      !raw.versions.every((version) => typeof version === "string")
    ) {
      return { status: "malformed" };
    }
    const id = baseId(raw.id);
    if (
      raw.state === "finalized" &&
      raw.title.length <= 500 &&
      (id === `/npm/${p.name}` || id === `/packages/${p.name}`) &&
      raw.versions.includes(p.version)
    ) {
      matches.push({ id, title: raw.title, version: p.version });
    }
  }
  const [match] = matches;
  return matches.length === 1 && match
    ? { status: "ok", value: match }
    : { status: matches.length > 1 ? "ambiguous" : "unavailable" };
}
function context(j: unknown): { content: unknown; source: unknown }[] {
  if (!j || typeof j !== "object") return [];
  const response = j as Record<string, unknown>;
  const codeSnippets = Array.isArray(response.codeSnippets) ? response.codeSnippets : [];
  const infoSnippets = Array.isArray(response.infoSnippets) ? response.infoSnippets : [];
  return [
    ...codeSnippets.flatMap((raw) => {
      if (!object(raw) || !Array.isArray(raw.codeList)) return [];
      return raw.codeList.map((entry) => ({
        content: object(entry) ? entry.code : undefined,
        source: raw.codeId,
      }));
    }),
    ...infoSnippets.map((entry) => ({
      content: object(entry) ? entry.content : undefined,
      source: object(entry) ? entry.pageId : undefined,
    })),
  ];
}
function source(x: string): string | undefined {
  if (x.length === 0 || Buffer.byteLength(x) > 500) return undefined;
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(x)) return x;
  try {
    const url = new URL(x);
    return url.protocol === "https:" &&
      url.origin === CONTEXT7_ORIGIN &&
      !url.username &&
      !url.password &&
      !url.hash
      ? x
      : undefined;
  } catch {
    return undefined;
  }
}
function sanitize(x: string, apiKey: string | undefined, maxBytes: number): string {
  let y = x
    .replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s'"<>]+/g, "[REDACTED:URL]")
    .replace(
      /(["'](?:api[_-]?key|token|authorization|password|secret)["']\s*:\s*)["'][^"']+["']/gi,
      '$1"[REDACTED:SECRET]"',
    )
    .replace(
      /(?:api[_-]?key|token|authorization|password|secret)\s*[:=]\s*(?:["'][^"']+["']|[^\s'"\x60},]+)/gi,
      "[REDACTED:SECRET]",
    );
  if (apiKey) y = y.replaceAll(apiKey, "[REDACTED:SECRET]");
  const bytes = Buffer.from(y);
  if (bytes.length <= maxBytes) return y;
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
}
class Big extends Error {}
function abortRace<T>(promise: Promise<T>, signal: AbortSignal, late?: (value: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = signal.aborted;
    const abort = () => {
      if (settled) return;
      settled = true;
      reject(new DOMException("", "AbortError"));
    };
    if (!settled) signal.addEventListener("abort", abort, { once: true });
    void promise.then(
      (value) => {
        if (settled) return void late?.(value);
        settled = true;
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
    if (settled) reject(new DOMException("", "AbortError"));
  });
}
async function settle(promise: Promise<unknown> | undefined): Promise<void> {
  if (!promise) return;
  await Promise.race([promise.catch(() => {}), new Promise((done) => setTimeout(done, 100))]);
}
async function body(r: Response, signal: AbortSignal): Promise<string> {
  const reader = r.body?.getReader();
  if (!reader) throw new Big();
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await abortRace(reader.read(), signal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > DOCUMENTATION_BODY_MAX_BYTES) throw new Big();
      chunks.push(value);
    }
  } finally {
    await settle(reader.cancel());
    reader.releaseLock();
  }
  const output = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(output);
}
