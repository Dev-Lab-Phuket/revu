import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

test("G3 docs describe shipped transport and unknown live evidence", async () => {
  for (const path of ["docs/ROADMAP.md", "openai-subscription.md"]) {
    const current = await readFile(join(import.meta.dir, "..", path), "utf8");
    expect(current).toContain("G3");
    expect(current).toContain("shipped");
    expect(current).toContain("unknown");
    expect(current).toContain("admission-only");
    expect(current).toContain("Phase 4");
  }
  const agents = await readFile(join(import.meta.dir, "../AGENTS.md"), "utf8");
  for (const line of [
    "- Review model strings and endpoint routing come from trusted configuration. DirectRunner remains the sole/default runner; OpenAI-compatible and native Anthropic API endpoints remain supported. The owner-approved `openai-subscription.md` §§4–9/10.2–10.3 permits owner-local OpenAI Codex authentication and the exactly pinned `@mariozechner/pi-ai` 0.73.1 transport inside DirectRunner. Pi-ai is an OAuth and transport library only: revu retains registry prompts/tools, execution loop, sandbox, budgets, evidence, stable-tool finalization with execution disabled, telemetry and run guards. No Pi/Codex/OpenCode harness, OpenCode fallback, implicit paid fallback, repository/environment credential source, hosted/multi-user subscription use, or relaxation of runtime trust boundaries is permitted. Credentials come only from the host-trusted auth_file. Endpoint fallback is permitted only through explicit trusted configuration, must be visibly labelled, and must use the actual endpoint's signature and billing. Agents may perform owner-local subscription inference and necessary token refresh using the saved host-trusted auth_file when explicitly authorized by the owner’s task; routine calls within that scope need no per-call cost approval. Tests and CI never perform live inference or OAuth calls. Interactive login, account changes, or credential changes beyond necessary token refresh require explicit owner direction. Configured cost/run/quota/concurrency/cooldown guards remain binding; no unlimited spend or automatic --force. Task authorization does not permit unrelated accounts/actions, paid fallback, secrets in logs, or changes to immutable tool scope/read-only reviewer boundaries. Unknown §3 results remain documented defaults, not backend acceptance or Phase 4 benchmark evidence.",
    "- Keep usage/cost/cache telemetry, timeout/cap partial accounting, run guards, CLI events and exit codes intact. Adding classifier changes the registry digest once. Preserve existing OpenAI-compatible and Anthropic Direct signatures; permit only the new OpenAI Codex transport contribution required by `openai-subscription.md` §4.4 and actual configured-fallback endpoint identity required by §6.4. Never include account identifiers or credentials in signatures.",
  ])
    expect(agents).toContain(line);
  expect(agents).toContain("codex-lifecycle.ts");
  for (const path of ["README.md", "config.example.toml"]) {
    const text = await readFile(join(import.meta.dir, "..", path), "utf8");
    for (const field of [
      "auth-owner",
      "model_map",
      "max_concurrency",
      "notional",
      "unofficial",
      "admission-only",
    ])
      expect(text).toContain(field);
  }
});

test("user-facing Codex guides preserve safety guarantees and evidence limits", async () => {
  const noImplicitPaidFallback =
    /(?:There is no implicit paid fallback|No mid-task switch, tool replay, auth\/unknown-quota\/transient fallback or implicit paid fallback)\./;
  expect("Revu supports implicit paid fallback.").not.toMatch(noImplicitPaidFallback);
  for (const path of ["README.md", "docs/openai-subscription-setup.md"]) {
    const text = (await readFile(join(import.meta.dir, "..", path), "utf8")).replace(/\s+/g, " ");
    expect(text).toContain("DirectRunner");
    expect(text).toMatch(/not a (?:coding-agent )?harness/);
    expect(text).toContain("auth_file");
    expect(text).toMatch(/unknown quota fails closed/i);
    expect(text).toContain("Fallback is empty by default.");
    expect(text).toContain("one-hop");
    expect(text).toContain("admission-only");
    expect(text).toMatch(/(?:No mid-task switch, tool replay|no active-task switch or tool replay)/i);
    expect(text).toMatch(noImplicitPaidFallback);
    expect(text).toContain("notional");
    expect(text).toMatch(/Missing usage(?:\/prices| or prices) remain incomplete\/unknown/);
  }
  const readme = (await readFile(join(import.meta.dir, "../README.md"), "utf8")).replace(/\s+/g, " ");
  expect(readme).toContain(
    "Backend instruction acceptance, account entitlement, cache effectiveness and benchmark parity are not established by offline tests.",
  );
  const setup = await readFile(join(import.meta.dir, "../docs/openai-subscription-setup.md"), "utf8");
  expect(setup).toContain(
    "A successful login or catalog entry does not establish model entitlement or backend instruction acceptance.",
  );
  expect(setup).toContain("Phase 4 owner benchmarks have not shipped.");
  expect(setup).toContain("A successful probe is not Phase 4 benchmark evidence.");
});
