// Offline oracle: capture actual requests made by the unchanged TS providers.
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { qmdEvidence } from "../../src/context/qmd.ts";
import { probeContext7 } from "../../src/documentation.ts";
import { GitHubAppAuth } from "../../src/github-app.ts";
import { HindsightClient } from "../../src/memory/hindsight.ts";
import { encodeRepoKey, learningRecordHash } from "../../src/memory/learnings.ts";
import { GhVcsProvider } from "../../src/vcs/gh.ts";
import type { Finding, Learning, ReviewInput } from "../../src/types.ts";

const dir = await mkdtemp(join(tmpdir(), "revu-provider-oracle-"));
const output = new URL("../../crates/revu/tests/golden/", import.meta.url);
const save = async (file: string, value: unknown) => {
  await writeFile(new URL(file, output), `${JSON.stringify(value, null, 2)}\n`);
};
const clock = Date.parse("2026-01-02T03:04:05.000Z");

try {
  const gh = join(dir, "gh");
  await writeFile(gh, `#!/bin/sh
printf '%s\\n' "$@" > "$0.args"
/bin/cat > "$0.stdin"
printf '%s\\n' '{"data":{"resolveReviewThread":{"thread":{"isResolved":true}}}}'
`, { mode: 0o700 });
  const vcs = new GhVcsProvider(gh);
  const ref = { repo: "example/project", number: 12 };
  const mutations = [];
  for (const [kind, threadId, body] of [
    ["reply", "PRRT_synthetic", "hello"],
    ["reply", "PRRT_other", "café 🦀\nline two"],
    ["resolve", "PRRT_synthetic", ""],
  ] as const) {
    if (kind === "reply") await vcs.reply(ref, threadId, body);
    else await vcs.resolveThread(ref, threadId);
    mutations.push({ kind, threadId, body,
      args: (await readFile(`${gh}.args`, "utf8")).trimEnd().split("\n"),
      request: JSON.parse(await readFile(`${gh}.stdin`, "utf8")),
    });
  }
  const appRequests: unknown[] = [];
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const app = new GitHubAppAuth({ appId: 99, privateKeyPath: join(dir, "key.pem"),
    readFile: async () => privateKey,
    apiBase: "http://127.0.0.1:1",
    clock: () => clock,
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const headers = new Headers(init?.headers);
      appRequests.push({ method: init?.method, path, accept: headers.get("accept"), version: headers.get("x-github-api-version"), authorizationScheme: headers.get("authorization")?.split(" ")[0] });
      if (path === "/app") return Response.json({ slug: "synthetic" });
      if (path === "/repos/example/project/installation") return Response.json({ id: 41 });
      if (path === "/app/installations/41/access_tokens") return Response.json({ token: "fixture-only", expires_at: "2026-01-02T04:04:05Z" });
      throw new Error(`unexpected App request: ${path}`);
    },
  });
  if ((await app.appIdentity()).slug !== "synthetic" || await app.tokenForRepo(ref.repo) !== "fixture-only") throw new Error("App fixture failed");
  await save("providers_vcs/oracle.json", { mutations, appRequests });

  const changedFiles = ["src/z.ts", "src/a.ts", "src/z.ts"];
  const qmdResult = { results: [
    { file: "docs/z.md", title: "Z", snippet: "Second", context: "Guide" },
    { file: "qmd://docs/a.md", title: "A", snippet: "First" },
    { file: "qmd://docs/a.md", title: "A", snippet: "First" },
    { file: "docs/invalid.md" },
  ] };
  const qmdRequests: string[][] = [];
  const evidence = await qmdEvidence({ cwd: dir, changed_files: changedFiles } as ReviewInput, {
    run: async (argv) => {
      qmdRequests.push(argv);
      return { code: 0, stdout: JSON.stringify(qmdResult) };
    },
  });
  if (!evidence) throw new Error("QMD fixture returned no evidence");
  await save("providers_context/oracle.json", { changedFiles, qmdResult, qmdRequests, evidence });

  const learning: Learning = { id: "L1", kind: "instruction", scope: "repo", pattern: "src/**",
    statement: "Keep café boundaries 🦀", source: { pr: 12, thread: "thread-1", author: "fixture" },
    hits: 0, last_hit: null, created: new Date(clock).toISOString() };
  const learningHashes = [learning, { ...learning, rule_id: "example.rule", aliases: ["old.rule", "older.rule"], hits: 2 }]
    .map((record) => ({ record, hash: learningRecordHash(record) }));
  const encodedRepos = [ref.repo, "other/has__separators", "Mixed.Case/under_score"].map((repo) => ({ repo, key: encodeRepoKey(repo) }));
  const hindsightRequests: unknown[] = [];
  const hindsight = new HindsightClient({ baseUrl: "http://127.0.0.1:1", reviewBankId: "review::example__project",
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      hindsightRequests.push({ method: init?.method, path, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
      return Response.json(path.endsWith("/recall") ? { results: [] } : {});
    },
  });
  const finding = { id: "a".repeat(40), kind: "bug", file: "src/main.ts", line: 7, title: "Fixture", body: "Public fixture body" } as Finding;
  await hindsight.recall([finding.file], 3);
  if (!(await hindsight.retainOutcome(finding, "accepted")).retained) throw new Error("Hindsight retain fixture failed");
  if (!(await hindsight.retainOutcome(finding, "question", "Fixture note", { source: "tui", actionId: "action-1", runId: "run-1", targetFingerprint: finding.id, author: "fixture", phase: "apply" })).retained) throw new Error("TUI retain fixture failed");

  const documentationRequests: unknown[] = [];
  const docs = await probeContext7({ enabled: true, apiKey: "fixture-only", clock: () => new Date(clock),
    fetch: async (input, init) => {
      const url = new URL(input);
      documentationRequests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), redirect: init?.redirect });
      if (url.pathname.endsWith("/search")) return Response.json({ results: [{ id: "/npm/react", title: "React", state: "finalized", versions: ["19.0.0"] }] });
      return Response.json({ infoSnippets: [{ pageId: "https://react.dev/reference/react", content: "Synthetic public documentation." }] });
    },
  });
  if (documentationRequests.length !== 2) throw new Error(`documentation fixture did not query context: ${JSON.stringify(docs)}`);
  await save("providers_memory_docs/oracle.json", { learningHashes, encodedRepos, hindsightRequests, documentationRequests });
} finally {
  await rm(dir, { recursive: true, force: true });
}
