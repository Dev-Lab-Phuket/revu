import { lstat, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ReadableStreamDefaultReader as WebStreamReader } from "node:stream/web";
import picomatch from "picomatch";
import { sanitizedChildEnv } from "../child-env.ts";
import { type Config, defaultConfigDir, loadConfig } from "../config.ts";
import type { ContextProvider } from "../context/provider.ts";
import { calculateCost } from "../cost.ts";
import { type Context7Options, probeContext7 } from "../documentation.ts";
import { GitHubAppAuth } from "../github-app.ts";
import { prepareInputPack } from "../input/pack.ts";
import { HindsightClient } from "../memory/hindsight.ts";
import { validateModelRoute } from "../model-overrides.ts";
import { expandPath, parseGithubOrigin } from "../path.ts";
import { resolveProfile } from "../profile.ts";
import { buildContextProvider } from "../providers.ts";
import {
  CODEX_CAPABILITY_POLICY,
  CODEX_PROBE_POLICY,
  CODEX_ROTATION_WARNING,
  resolveCodexModel,
} from "../runner/codex-capabilities.ts";
import { assertCodexOwnerLocal } from "../runner/codex-credentials.ts";
import type { isolatedCodexInference, isolatedCodexOAuth } from "../runner/codex-isolation.ts";
import { CodexOAuthCancelled, inspectIsolatedCodexSdk } from "../runner/codex-isolation.ts";
import { CodexLifecycle } from "../runner/codex-lifecycle.ts";
import { CodexTransportError, type CodexUsage } from "../runner/codex-raw-response.ts";
import { type CodexExecutionContext, codexCoordinator, resolveCodexAuthFile } from "../runner/codex-route.ts";
import { LayaOnnxDecisionClient, loadLayaSdk } from "../runner/decision-onnx.ts";
import { verifyLayaBundle } from "../runner/laya-bundle.ts";
import { resolveOptionalModule } from "../runner/optional-module.ts";
import { createRunner } from "../runner/routing.ts";
import { type Runner, partialRun } from "../runner/runner.ts";
import { validateEndpoint } from "../runner/transport.ts";
import { DECISION_QUESTIONS } from "../stages/decision-coordinator.ts";
import {
  type DecisionCalibration,
  calibrationFor,
  readDecisionCalibration,
} from "../stages/decision-state.ts";
import { renderReviewBank } from "../stages/recall.ts";
import { appendRoleInstructions, parseFindings } from "../stages/review.ts";
import { type InFlightRun, type RunAccounting, StateDb, defaultStatePath } from "../state/db.ts";
import { GhVcsProvider } from "../vcs/gh.ts";
import {
  CODEX_STORAGE_DIAGNOSTIC,
  authRepositoryRoots,
  codexStatusText,
  createDefaultCodexAuth,
} from "./auth.ts";
import { defaultPlistPath } from "./launchd.ts";
import { worktreeCandidates } from "./prune.ts";

type Status = "pass" | "warn" | "fail";
type GithubAppAuthLike = Pick<
  GitHubAppAuth,
  | "appJwt"
  | "appIdentity"
  | "resolveInstallation"
  | "installationPermissions"
  | "tokenForRepo"
  | "repoReadProbe"
>;

type ThreadProbe = Pick<GhVcsProvider, "listOpenPrs" | "listThreads">;
export interface DoctorCheck {
  name: string;
  status: Status;
  detail: string;
}
export interface DoctorResult {
  ok: boolean;
  checks: DoctorCheck[];
  accounting: RunAccounting | null;
  text: string;
}
export interface DoctorDeps {
  loadConfig?: typeof loadConfig;
  gh?: (args: string[]) => Promise<{ ok: boolean; detail: string }>;
  runnerCheck?: (config: Config) => Promise<{ ok: boolean; detail: string }>;
  /** Injected discovery transport; GET only, never inference. */
  modelsFetch?: typeof fetch;
  hindsightCheck?: (config: Config) => Promise<{ ok: boolean; detail: string }>;
  state?: Pick<StateDb, "runAccounting" | "close"> &
    Partial<Pick<StateDb, "inFlightRuns" | "pruneChunkResults">>;
  stateOpen?: typeof StateDb.open;
  configPath?: string;
  stat?: typeof stat;
  authFactory?: (config: Config) => GithubAppAuthLike;
  vcsFactory?: (auth: GithubAppAuthLike) => ThreadProbe;
  repoNames?: (config: Config) => Promise<string[]> | string[];
  modelProbe?: string;
  probeRunner?: (config: Config) => Runner;
  probeTempDir?: string;
  now?: () => number;
  tempDir?: string;
  contextFactory?: (config: Config) => Pick<ContextProvider, "check">;
  documentationProbe?: boolean;
  probeContext7?: (options: Context7Options) => ReturnType<typeof probeContext7>;
  deep?: boolean;
  optionalModuleResolve?: typeof resolveOptionalModule;
  codexAuthFactory?: typeof createDefaultCodexAuth;
  codexSdkInspect?: typeof inspectIsolatedCodexSdk;
  /** Host-owned context, never a CLI/config flag. */
  codexContext?: CodexExecutionContext;
  codexEndpoints?: string[];
  codexInference?: typeof isolatedCodexInference;
  codexOAuth?: typeof isolatedCodexOAuth;
  ci?: boolean;
  liveCodex?: boolean;
}

export async function runDoctor(deps: DoctorDeps = {}): Promise<DoctorResult> {
  const checks: DoctorCheck[] = [];
  await checkCodexAuth(checks, deps);
  const config = await checkConfig(checks, deps);
  if (config) await checkCodexEndpoints(checks, config, deps);
  if (config) await checkDecisionCalibration(checks, deps);
  if (config) await checkOnnxDecisionBackend(checks, config, deps);
  if (config) {
    checkProviders(checks, config);
    await checkContextProvider(checks, config, deps);
    await checkDocumentation(checks, config, deps);
    checkLegacyReviewKeys(checks, config);
    await checkFixAgent(checks, config);
    await checkRunner(checks, config, deps.runnerCheck ?? defaultRunnerCheck);
    if (!deps.runnerCheck || deps.modelsFetch) await checkEndpointModels(checks, config, deps.modelsFetch);
    if (deps.modelProbe && !deps.codexEndpoints?.length) {
      const target = Object.entries(config.engine.direct?.models ?? {}).find(([glob]) =>
        picomatch.isMatch(deps.modelProbe as string, glob),
      )?.[1];
      if (target && config.engine.direct?.endpoints[target]?.transport === "openai-codex")
        checks.push({
          name: "model-probe",
          status: "fail",
          detail:
            "Subscription probe requires --deep, explicit --endpoint and REVU_LIVE_OPENAI_CODEX=1 outside CI; not dispatched",
        });
      else await checkModelProbe(checks, config, deps.modelProbe, deps);
    } else {
      await checkGithubAuth(checks, config, deps);
      if (config.memory.provider === "hindsight")
        await checkHindsight(checks, config, deps.hindsightCheck ?? defaultHindsightCheck);
      await checkLaunchd(checks);
    }
  }
  if (deps.modelProbe) {
    const ok = checks.every((check) => check.status !== "fail");
    return { ok, checks, accounting: null, text: render(checks, null, null) };
  }
  let statePath: string | null = null;
  try {
    statePath = defaultStatePath();
  } catch (error) {
    checks.push({ name: "state", status: "fail", detail: bound(message(error)) });
  }
  const accounting = statePath ? await checkAccounting(checks, deps) : null;
  const ok = checks.every((check) => check.status !== "fail");
  return { ok, checks, accounting, text: render(checks, accounting, statePath) };
}

/** Advisory discovery only: ordinary OpenAI-compatible services need not expose /models. */
export async function checkEndpointModels(
  checks: DoctorCheck[],
  config: Config,
  request: typeof fetch = fetch,
): Promise<void> {
  const direct = config.engine.direct;
  if (!direct) return;
  for (const [name, endpoint] of Object.entries(direct.endpoints)) {
    if (endpoint.transport !== "openai-compatible") continue;
    const check: DoctorCheck = {
      name: `models:${name}`,
      status: "warn",
      detail: "Model discovery unavailable; not a runtime requirement",
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    let reader: WebStreamReader<Uint8Array> | undefined;
    try {
      const base = validateEndpoint(endpoint.base_url);
      const key = endpoint.api_key_env ? process.env[endpoint.api_key_env] : undefined;
      if ((base.protocol === "https:" && !endpoint.api_key_env) || (endpoint.api_key_env && !key)) {
        check.detail = "Model discovery skipped: configured API key environment variable is unset";
        continue;
      }
      const response = await request(`${endpoint.base_url.replace(/\/+$/, "")}/models`, {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
        headers: key ? { Authorization: `Bearer ${key}` } : {},
      });
      if (!response.ok) {
        check.detail = `Model discovery unavailable (HTTP ${response.status}); not a runtime requirement`;
        await response.body?.cancel();
        continue;
      }
      reader = response.body?.getReader();
      if (!reader) throw new Error("missing body");
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 262144) throw new Error("discovery body limit");
        chunks.push(part.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (!payload || typeof payload !== "object" || !("data" in payload) || !Array.isArray(payload.data))
        throw new Error("invalid discovery");
      const ids = new Set(
        payload.data.flatMap((item: unknown) =>
          item && typeof item === "object" && "id" in item && typeof item.id === "string" ? [item.id] : [],
        ),
      );
      const selected = new Set(
        [...Object.values(config.models), ...Object.keys(endpoint.model_map ?? {})].filter(
          (model): model is string => typeof model === "string",
        ),
      );
      let targets = 0;
      let missing = 0;
      for (const model of selected) {
        const route = Object.entries(direct.models).find(([glob]) => picomatch.isMatch(model, glob))?.[1];
        if (route !== name) continue;
        targets++;
        if (!ids.has(endpoint.model_map?.[model] ?? model)) missing++;
      }
      check.status = missing ? "warn" : "pass";
      check.detail = `GET /models: ${ids.size} IDs; ${targets} effective model targets checked; ${missing} absent; discovery does not prove tool support or entitlement`;
    } catch {
      // Never print provider bodies, URLs, headers, keys, or exception text.
      check.detail =
        "Model discovery unavailable, invalid, timed out or exceeded 256 KiB; not a runtime requirement";
    } finally {
      controller.abort();
      clearTimeout(timer);
      await reader?.cancel().catch(() => {});
      checks.push(check);
    }
  }
}

/** Optional owner-local Auth diagnostics only: never acquire/refresh credentials or infer. */
async function checkCodexAuth(checks: DoctorCheck[], deps: DoctorDeps): Promise<void> {
  try {
    assertCodexOwnerLocal(deps.codexContext ?? { kind: "owner-local" });
    const status = (deps.codexAuthFactory ?? createDefaultCodexAuth)({
      repositoryRoots: authRepositoryRoots(undefined),
      context: deps.codexContext ?? { kind: "owner-local" },
    }).status();
    checks.push({
      name: "auth:openai-codex",
      status: status.loggedIn && (status.expires ?? 0) > (deps.now ?? Date.now)() ? "pass" : "warn",
      detail: codexStatusText(status, (deps.now ?? Date.now)()),
    });
  } catch {
    checks.push({ name: "auth:openai-codex", status: "warn", detail: CODEX_STORAGE_DIAGNOSTIC });
  }
  try {
    const sdk = await (deps.codexSdkInspect ?? inspectIsolatedCodexSdk)();
    checks.push({
      name: "sdk:openai-codex",
      status: "pass",
      detail: `pi-ai ${sdk.version}; OAuth and transport imports available; subscription transport shipped; instructions=${CODEX_CAPABILITY_POLICY.instructions.source} v${CODEX_CAPABILITY_POLICY.instructions.version}; backend acceptance ${CODEX_CAPABILITY_POLICY.instructions.backendAcceptance}; live §3 observations unknown`,
    });
  } catch (error) {
    if (error instanceof CodexOAuthCancelled) throw error;
    checks.push({
      name: "sdk:openai-codex",
      status: "warn",
      detail:
        "Codex OAuth SDK unavailable; rebuild/install revu with pinned pi-ai 0.73.1 and use loopback callback host 127.0.0.1 (API reviews unaffected)",
    });
  }
  checks.push({
    name: "subscription-access",
    status: "warn",
    detail: `unofficial subscription access; may change or stop working; ${CODEX_ROTATION_WARNING}`,
  });
}

/** Local inspection is model-free; only explicitly selected endpoints can probe. */
export async function checkCodexEndpoints(
  checks: DoctorCheck[],
  config: Config,
  deps: DoctorDeps,
): Promise<void> {
  const context = deps.codexContext ?? { kind: "owner-local" as const };
  try {
    assertCodexOwnerLocal(context);
  } catch {
    checks.push({
      name: "codex-context",
      status: "fail",
      detail: "Codex requires trusted owner-local context; hosted/multi-user/on-behalf use refused",
    });
    return;
  }
  const endpoints = config.engine.direct?.endpoints ?? {};
  for (const [name, endpoint] of Object.entries(endpoints)) {
    if (endpoint.transport !== "openai-codex") continue;
    try {
      const authFile = resolveCodexAuthFile(endpoint, context, undefined, authRepositoryRoots(config));
      const status = (deps.codexAuthFactory ?? createDefaultCodexAuth)({
        authFile,
        context,
        repositoryRoots: authRepositoryRoots(config),
      }).status();
      const cooldown = await codexCoordinator(endpoint, config, context).cooldown(Date.now(), {
        timeoutMs: 1000,
      });
      checks.push({
        name: `codex:${name}`,
        status: status.loggedIn && (status.expires ?? 0) > Date.now() ? "pass" : "warn",
        detail: `${codexStatusText(status)}; max_concurrency=${endpoint.max_concurrency}; instructions=${CODEX_CAPABILITY_POLICY.instructions.source}; backend acceptance unverified; cooldown=${cooldown ? `${cooldown.classification} until ${new Date(cooldown.resetsAt).toISOString()}` : "none"}`,
      });
    } catch {
      checks.push({
        name: `codex:${name}`,
        status: "warn",
        detail: `${CODEX_STORAGE_DIAGNOSTIC}; max_concurrency=${endpoint.max_concurrency}; cooldown=unavailable; backend acceptance unverified`,
      });
    }
  }
  if (!deps.deep) {
    if (deps.codexEndpoints?.length)
      checks.push({
        name: "codex-deep",
        status: "warn",
        detail: "Subscription probe not dispatched: explicit endpoints require --deep and owner live opt-in",
      });
    return;
  }
  const selected = [...new Set(deps.codexEndpoints ?? [])];
  if (
    (deps.ci ?? Boolean(process.env.CI)) ||
    !(deps.liveCodex ?? process.env.REVU_LIVE_OPENAI_CODEX === "1") ||
    !selected.length
  ) {
    checks.push({
      name: "codex-deep",
      status: "warn",
      detail:
        "Subscription probe not dispatched: requires non-CI owner-local context, REVU_LIVE_OPENAI_CODEX=1 and explicit --endpoint selection",
    });
    return;
  }
  const operation = new AbortController();
  let cancelled: CodexOAuthCancelled | undefined;
  const cancel = (signal: "SIGINT" | "SIGTERM") => {
    cancelled ??= new CodexOAuthCancelled(signal);
    operation.abort();
  };
  const sigint = () => cancel("SIGINT");
  const sigterm = () => cancel("SIGTERM");
  process.on("SIGINT", sigint);
  process.on("SIGTERM", sigterm);
  try {
    for (const name of selected) {
      if (cancelled) throw cancelled;
      const endpoint = endpoints[name];
      const started = Date.now();
      const controller = new AbortController();
      const timeoutMs = Math.min(
        CODEX_PROBE_POLICY.timeoutMs,
        config.engine.task_timeout_ms,
        endpoint?.transport === "openai-codex" ? endpoint.request_timeout_ms : CODEX_PROBE_POLICY.timeoutMs,
      );
      const deadline = started + timeoutMs;
      const signal = AbortSignal.any([operation.signal, controller.signal]);
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      // One inference only: retain its measured usage if auth recovery replaces the error.
      let failureUsage: CodexUsage | undefined;
      try {
        if (endpoint?.transport !== "openai-codex") throw new Error("selection");
        const model = deps.modelProbe ?? Object.keys(endpoint.model_map ?? {})[0];
        if (!model) throw new Error("model");
        const descriptor = resolveCodexModel(endpoint, model);
        const lifecycle = new CodexLifecycle(
          endpoint,
          context,
          authRepositoryRoots(config),
          deps.codexInference,
          deps.codexOAuth,
        );
        let dispatched = false;
        const response = await lifecycle.complete(
          {
            model: descriptor.id,
            instructions: CODEX_PROBE_POLICY.instructions,
            messages: [{ role: "user", content: CODEX_PROBE_POLICY.prompt, timestamp: started }],
            tools: [],
            toolChoice: "none",
            sessionId: crypto.randomUUID(),
          },
          signal,
          deadline,
          (usage) => {
            failureUsage = usage;
          },
          () => {},
          () => {
            if (dispatched) throw new CodexTransportError("policy");
            dispatched = true;
          },
        );
        if (cancelled) throw cancelled;
        checks.push({
          name: `codex-deep:${name}`,
          status: "pass",
          detail: `latency_ms=${Date.now() - started}; usage=${JSON.stringify(response.usage)}; billing=subscription; no fallback; backend acceptance remains unverified`,
        });
      } catch (error) {
        // complete() has drained the worker and released admission before cancellation escapes.
        if (cancelled) throw cancelled;
        checks.push({
          name: `codex-deep:${name}`,
          status: "fail",
          detail: `probe failed: ${error instanceof CodexTransportError ? error.code : "configuration/auth unavailable"}; latency_ms=${Date.now() - started}; usage=${JSON.stringify(failureUsage ?? (error instanceof CodexTransportError ? error.usage : null))}; no retry or fallback`,
        });
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    process.removeListener("SIGINT", sigint);
    process.removeListener("SIGTERM", sigterm);
  }
}

async function checkModelProbe(
  checks: DoctorCheck[],
  config: Config,
  model: string,
  deps: DoctorDeps,
): Promise<void> {
  try {
    validateModelRoute(model);
    const cwd = await mkdtemp(join(deps.probeTempDir ?? tmpdir(), "revu-model-probe-"));
    const files = ["alpha.ts", "beta.ts", "gamma.ts"];
    const profile = resolveProfile({ config });
    const maxTurns = profile.max_turns?.correctness ?? 45;
    const input = {
      repo: "revu/doctor-probe",
      cwd,
      mode: "branch" as const,
      base_sha: "0000000",
      head_sha: "0000001",
      changed_files: files,
      hunks: files.map((file) => ({
        file,
        text: `@@ -0,0 +1 @@\n+export const ${file.slice(0, -3)} = 1;`,
        new_start: 1,
        new_lines: 1,
        added_lines: [1],
      })),
    };
    try {
      await Promise.all(
        files.map((file) => writeFile(join(cwd, file), `export const ${file.slice(0, -3)} = 1;\n`)),
      );
      const prompt = await appendRoleInstructions(
        prepareInputPack(input, new Map()).render({
          reviewer: "correctness",
          toolReadBudget: Math.max(0, maxTurns - 5),
        }),
        "correctness",
      );
      const now = deps.now ?? Date.now;
      const started = now();
      const runner = deps.probeRunner?.(config) ?? createRunner(config);
      const result = await runner.run({
        agent: "reviewer",
        prompt,
        cwd,
        model,
        timeoutMs: 100_000,
        maxTurns,
      });
      const findings = parseFindings(result.text);
      const cost = calculateCost(model, result.usage, config.prices);
      checks.push({
        name: "model-probe",
        status: "pass",
        detail: probeDetail(model, maxTurns, now() - started, result, findings.length, cost),
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  } catch (error) {
    const partial = partialRun(error);
    checks.push({
      name: "model-probe",
      status: "fail",
      detail: `failed: ${bound(message(error))}${partial ? `; ${probeUsage(partial.usage, partial.timed_out, partial.finalized_after_cap, partial.usageDetailsComplete, partial.cacheReadComplete)}` : ""}`,
    });
  }
}

function probeDetail(
  model: string,
  maxTurns: number,
  wallMs: number,
  result: {
    usage: {
      input: number;
      cache_read: number;
      cache_write: number;
      output: number;
      reasoning: number;
      turns: number;
    };
    timed_out?: boolean;
    finalized_after_cap?: boolean;
    usageDetailsComplete?: boolean;
    cacheReadComplete?: boolean;
    usage_fields?: string[];
    usage_fields_other?: number;
  },
  findings: number,
  cost: { cost_usd: number; priced: boolean },
): string {
  return [
    `model=${model}`,
    `cap=${maxTurns} turns / 100 s`,
    `wall=${(wallMs / 1000).toFixed(3)}s`,
    probeUsage(
      result.usage,
      result.timed_out,
      result.finalized_after_cap,
      result.usageDetailsComplete,
      result.cacheReadComplete,
    ),
    ...(result.usage_fields
      ? [`usage_fields=${result.usage_fields.join(",")}; other=${result.usage_fields_other ?? 0}`]
      : []),
    `cost=${cost.priced ? `$${cost.cost_usd.toFixed(8)}` : "unknown"}`,
    "parsed_array=yes",
    `findings=${findings}`,
  ].join("; ");
}

function probeUsage(
  usage: {
    input: number;
    cache_read: number;
    cache_write: number;
    output: number;
    reasoning: number;
    turns: number;
  },
  timedOut: boolean | undefined,
  finalizedAfterCap: boolean | undefined,
  detailsComplete?: boolean,
  cacheComplete?: boolean,
): string {
  const cacheKnown = (cacheComplete ?? detailsComplete) !== false;
  const tokens =
    detailsComplete === false
      ? `prompt:${usage.input + usage.cache_read},completion:${usage.output + usage.reasoning},cache_read:${cacheKnown ? usage.cache_read : "unavailable"},cache_write:${cacheKnown ? usage.cache_write : "unavailable"},reasoning:unavailable,turns:${usage.turns}; configured-price cost conservative, not an exact invoice`
      : `input:${usage.input},cache_read:${cacheKnown ? usage.cache_read : "unavailable"},cache_write:${cacheKnown ? usage.cache_write : "unavailable"},output:${usage.output},reasoning:${usage.reasoning},turns:${usage.turns}`;
  return `tokens=${tokens}; timed_out=${timedOut === true}; finalized_after_cap=${finalizedAfterCap === true}`;
}

async function checkConfig(checks: DoctorCheck[], deps: DoctorDeps): Promise<Config | null> {
  try {
    const config = await (deps.loadConfig ?? loadConfig)(deps.configPath);
    checks.push({ name: "config", status: "pass", detail: `loaded ${config.repos.length} repos` });
    return config;
  } catch (error) {
    checks.push({ name: "config", status: "fail", detail: message(error) });
    return null;
  }
}

async function checkDecisionCalibration(checks: DoctorCheck[], deps: DoctorDeps): Promise<void> {
  const configDir = deps.configPath ? dirname(deps.configPath) : defaultConfigDir();
  const path = join(configDir, "decisions/calibration.json");
  try {
    JSON.parse(await readFile(path, "utf8"));
    const rows = await readDecisionCalibration(configDir);
    const current = currentCalibration(rows);
    checks.push({
      name: "decision-calibration",
      status: "pass",
      detail: [path, `valid=${rows.length}`, `current=${current.count}`, `models=${current.models}`].join(
        "; ",
      ),
    });
  } catch (error) {
    checks.push({
      name: "decision-calibration",
      status: "warn",
      detail: `${path}; valid=0; unavailable: ${bound(message(error))}`,
    });
  }
}

async function checkOnnxDecisionBackend(
  checks: DoctorCheck[],
  config: Config,
  deps: DoctorDeps,
): Promise<void> {
  if (config.decisions.backend === "off") {
    checks.push({ name: "decisions-onnx", status: "pass", detail: "backend=off" });
    return;
  }
  if (config.decisions.backend === "laya-http") {
    checks.push({ name: "decisions-onnx", status: "pass", detail: "backend=laya-http; ONNX not selected" });
    return;
  }
  const onnx = config.decisions.onnx;
  if (!onnx) {
    checks.push({
      name: "decisions-onnx",
      status: "warn",
      detail: "backend=laya-onnx; [decisions.onnx] unconfigured",
    });
    return;
  }
  const dir = expandPath(onnx.model_dir);
  const bundle = await verifyLayaBundle(dir);
  const exists = await lstat(dir).then(
    () => true,
    () => false,
  );
  const bundleStatus = bundle
    ? "valid"
    : !exists && onnx.model_dir === "~/.cache/revu/laya-onnx/typed-decisions"
      ? "unconfigured"
      : exists
        ? "invalid"
        : "missing";
  const sdk = onnxSdkStatus(deps.optionalModuleResolve);
  const detail = [
    "backend=laya-onnx",
    `dir=${dir}`,
    `bundle=${bundleStatus}`,
    ...(bundle ? [`model=${bundle.model_id}`, `max_len=${bundle.max_len}`] : []),
    `sdk=${sdk.available ? "available" : "unavailable"}`,
    sdk.detail,
    `worker=${onnx.worker}`,
    "memory≈2GB",
  ].join("; ");
  checks.push({ name: "decisions-onnx", status: bundle && sdk.available ? "pass" : "warn", detail });
  if (!deps.deep || !bundle || !sdk.available) return;
  let client: LayaOnnxDecisionClient | undefined;
  try {
    client = new LayaOnnxDecisionClient({
      modelDir: dir,
      timeoutMs: config.decisions.timeout_ms,
      loadTimeoutMs: onnx.load_timeout_ms,
      threads: onnx.threads,
      load: loadLayaSdk,
    });
    const result = await client.decide(
      { files: [] },
      {
        smoke: {
          type: "noul",
          instructions: "Return whether this fixed empty decision payload needs review.",
        },
      },
    );
    checks.push({
      name: "decisions-onnx-deep",
      status: result?.answers.smoke ? "pass" : "warn",
      detail: result?.answers.smoke ? `smoke=valid; latency_ms=${result.latency_ms}` : "smoke=unavailable",
    });
  } catch (error) {
    checks.push({
      name: "decisions-onnx-deep",
      status: "warn",
      detail: `smoke=failed; ${bound(message(error))}`,
    });
  } finally {
    await client?.close();
  }
}

export function onnxSdkStatus(resolveModule = resolveOptionalModule): { available: boolean; detail: string } {
  const laya = resolveModule("@receptron/laya");
  if (!laya.available) return { available: false, detail: laya.error };
  const runtime = resolveModule("onnxruntime-node");
  if (!runtime.available) return { available: false, detail: runtime.error };
  return { available: true, detail: "laya=available; runtime=available" };
}

function currentCalibration(rows: DecisionCalibration[]): { count: number; models: string } {
  const models = new Map<string, number>();
  for (const row of rows) {
    const definition = DECISION_QUESTIONS[row.question as keyof typeof DECISION_QUESTIONS];
    if (
      !definition ||
      !calibrationFor(
        [row],
        row.model,
        row.question,
        Object.keys(definition.criteria ?? {}).sort(),
        definition.version,
      )
    )
      continue;
    models.set(row.model, (models.get(row.model) ?? 0) + 1);
  }
  const grouped = [...models]
    .sort(([left], [right]) => left.localeCompare(right))
    .slice(0, 8)
    .map(([model, count]) => `${model}:${count}`);
  return {
    count: [...models.values()].reduce((total, count) => total + count, 0),
    models: grouped.length ? `${grouped.join(",")}${models.size > 8 ? ",…" : ""}` : "none",
  };
}
function checkProviders(checks: DoctorCheck[], config: Config): void {
  checks.push({
    name: "providers",
    status: "pass",
    detail: `context=${config.context.provider}, memory=${config.memory.provider}`,
  });
}
function documentationDetail(status: string, requests?: number): string {
  return requests === undefined ? status : `status=${status}; requests=${requests}`;
}

async function checkDocumentation(checks: DoctorCheck[], config: Config, deps: DoctorDeps): Promise<void> {
  if (!config.documentation.enabled) {
    checks.push({ name: "documentation", status: "warn", detail: "disabled" });
    return;
  }
  const apiKey = process.env.CONTEXT7_API_KEY;
  if (!apiKey) {
    checks.push({ name: "documentation", status: "warn", detail: "enabled; CONTEXT7_API_KEY missing" });
    return;
  }
  if (config.documentation.packages.length === 0) {
    checks.push({ name: "documentation", status: "warn", detail: "enabled; key present; packages empty" });
  } else {
    checks.push({ name: "documentation", status: "pass", detail: "enabled; key present" });
  }
  if (!deps.documentationProbe) return;
  try {
    const evidence = await (deps.probeContext7 ?? probeContext7)({ enabled: true, apiKey });
    checks.push({
      name: "documentation-probe",
      status: evidence.status === "ok" ? "pass" : "warn",
      detail: documentationDetail(evidence.status, evidence.requests.attempted),
    });
  } catch {
    checks.push({ name: "documentation-probe", status: "warn", detail: "status=unavailable; requests=0" });
  }
}
async function checkContextProvider(checks: DoctorCheck[], config: Config, deps: DoctorDeps): Promise<void> {
  if (config.context.provider !== "gitnexus") return;
  const context = (deps.contextFactory ?? buildContextProvider)(config);
  for (const repo of config.repos) {
    const name = `gitnexus:${repo.path}`;
    try {
      const result = await context.check(expandPath(repo.path));
      checks.push({ name, status: result.ok ? "pass" : "warn", detail: bound(result.detail) });
    } catch (error) {
      checks.push({ name, status: "warn", detail: bound(`unavailable: ${message(error)}`) });
    }
  }
}
function checkLegacyReviewKeys(checks: DoctorCheck[], config: Config): void {
  if (!config.legacy_review_keys.length) return;
  checks.push({
    name: "legacy-review-keys",
    status: "warn",
    detail: legacyReviewDetail(config.legacy_review_keys),
  });
}
function legacyReviewDetail(keys: string[]): string {
  return [keys.join(", "), "is deprecated; use inline_min_severity, nitpicks, max_inline"].join(" ");
}
async function checkFixAgent(checks: DoctorCheck[], config: Config): Promise<void> {
  if (!config.repos.some((repo) => repo.fix_agent)) return;
  const model = config.models.fixer ?? config.models.correctness;
  const result = await createRunner(config).check();
  checks.push({ name: "fixer-backend", status: result.ok ? "pass" : "fail", detail: "backend=direct" });
  checks.push({
    name: "fix-agent",
    status: result.ok ? "pass" : "fail",
    detail: result.ok ? `direct fixer (${model}): host-scoped edit_file only` : result.detail,
  });
}
async function checkGithubAuth(checks: DoctorCheck[], config: Config, deps: DoctorDeps): Promise<void> {
  if (config.github.auth === "gh") {
    await checkTool(checks, "gh", deps.gh ?? defaultGh, ["auth", "status"], "fail");
    return;
  }
  await checkTool(checks, "gh", deps.gh ?? defaultGh, ["--version"], "fail");
  const keyOk = await checkAppKey(checks, config, deps.stat ?? stat);
  if (!keyOk) return;
  const auth =
    deps.authFactory?.(config) ??
    new GitHubAppAuth({
      appId: config.github.app_id ?? 0,
      privateKeyPath: config.github.private_key_path,
      installations: config.github.installations,
    });
  if (!(await checkStep(checks, "github-app-jwt", () => auth.appJwt(), "signed locally"))) return;
  const identity = await checkStep(checks, "github-app", () => auth.appIdentity(), "app identity reachable");
  if (identity) {
    const check = checks.at(-1);
    if (check?.name === "github-app")
      check.detail = `name=${identity.name ?? ""}, external_url=${identity.external_url ?? ""}, html_url=${identity.html_url ?? ""}`;
  }
  const settingsUrl = identity ? appSettingsUrl(identity) : "";
  const repos = await repoNames(config, deps);
  for (const failure of repos.failures)
    checks.push({ name: `github-repo-discovery:${failure.path}`, status: "fail", detail: failure.detail });
  for (const repo of repos.names) {
    const install = await checkStep(
      checks,
      `github-installation:${repo}`,
      () => auth.resolveInstallation(repo),
      "installation found",
    );
    if (!install) continue;
    const permissions = await checkStep(
      checks,
      `github-installation-permissions:${repo}`,
      () => auth.installationPermissions(repo),
      "Contents and Pull requests write",
    );
    if (!permissions) continue;
    const issuesWrite = permissions.issues === "write";
    checks.push({
      name: `github-installation-issues:${repo}`,
      status: issuesWrite ? "pass" : "fail",
      detail: issuesWrite
        ? "Issues: write (command reactions)"
        : `missing Issues: write; required for command-reaction operations${settingsUrl}`,
    });
    const missing = [
      permissions.contents === "write" ? undefined : "Contents: write",
      permissions.pull_requests === "write" ? undefined : "Pull requests: write",
    ].filter((value): value is string => !!value);
    if (missing.length) {
      const check = checks.find((item) => item.name === `github-installation-permissions:${repo}`);
      if (check) {
        check.status = "fail";
        check.detail = `missing ${missing.join(", ")}${settingsUrl}`;
      }
      continue;
    }
    const token = await checkStep(
      checks,
      `github-token:${repo}`,
      () => auth.tokenForRepo(repo),
      "installation token minted",
    );
    if (!token) continue;
    const [owner, name] = repo.split("/") as [string, string];
    await checkStep(
      checks,
      `github-repo-read:${repo}`,
      () => auth.repoReadProbe(owner, name),
      "repo read ok",
    );
    await checkResolveCapability(checks, repo, auth, deps);
  }
}

function appSettingsUrl(identity: Awaited<ReturnType<GithubAppAuthLike["appIdentity"]>>): string {
  return identity.slug ? `; update https://github.com/settings/apps/${identity.slug}/permissions` : "";
}

async function checkResolveCapability(
  checks: DoctorCheck[],
  repo: string,
  auth: GithubAppAuthLike,
  deps: DoctorDeps,
): Promise<void> {
  const name = `github-thread-resolve:${repo}`;
  try {
    const vcs =
      deps.vcsFactory?.(auth) ??
      new GhVcsProvider("gh", { tokenForRepo: (value) => auth.tokenForRepo(value) });
    const prs = await vcs.listOpenPrs(repo);
    let failure: unknown;
    let succeeded = false;
    for (const pr of [...prs].sort((a, b) => b.number - a.number)) {
      let result: Awaited<ReturnType<typeof vcs.listThreads>>;
      try {
        result = await vcs.listThreads(pr);
        succeeded = true;
      } catch (error) {
        failure = error;
        continue;
      }
      const partialNote = result.status === "partial" ? `; ${result.notes.join("; ")}` : "";
      if (!result.threads.length) {
        if (result.status !== "ok") {
          checks.push({
            name,
            status: "warn",
            detail: `not tested: PR #${pr.number}; ${result.notes.join("; ")} (API: GraphQL reviewThreads)`,
          });
          return;
        }
        continue;
      }
      const unresolved = result.threads.filter((thread) => !thread.resolved);
      if (!unresolved.length) {
        checks.push({
          name,
          status: "warn",
          detail: `not tested: PR #${pr.number}; marked=${result.threads.length}, unresolved=0${partialNote} (API: GraphQL reviewThreads)`,
        });
        return;
      }
      const [thread] = [...unresolved].sort((a, b) => newest(b) - newest(a));
      if (!thread) continue;
      if (thread.viewer_can_resolve === undefined) {
        checks.push({
          name,
          status: "warn",
          detail: `unavailable: PR #${pr.number}, marked=${result.threads.length}, unresolved=${unresolved.length}; viewerCanResolve omitted${partialNote} (API: GraphQL reviewThreads)`,
        });
        return;
      }
      checks.push({
        name,
        status: thread.viewer_can_resolve ? "pass" : "fail",
        detail: `PR #${pr.number}, marked=${result.threads.length}, unresolved=${unresolved.length}; newest thread=${thread.id}, viewerCanResolve=${thread.viewer_can_resolve}${partialNote} (API: GraphQL reviewThreads)`,
      });
      return;
    }
    if (failure && !succeeded) throw failure;
    checks.push({
      name,
      status: "warn",
      detail: "not tested: no revu threads on open PRs (API: GraphQL reviewThreads)",
    });
  } catch (error) {
    checks.push({ name, status: "warn", detail: `unavailable: ${bound(message(error))}` });
  }
}

function newest(thread: { comments: { created_at: string }[] }): number {
  return Math.max(...thread.comments.map((comment) => Date.parse(comment.created_at) || 0));
}

async function checkAppKey(checks: DoctorCheck[], config: Config, statFn: typeof stat): Promise<boolean> {
  try {
    const info = await statFn(expandPath(config.github.private_key_path));
    const ok = info.isFile() && (info.mode & 0o077) === 0;
    checks.push({
      name: "github-app-key",
      status: ok ? "pass" : "fail",
      detail: ok
        ? "private key file present; no group/other permission bits"
        : "private key must be a regular file with mode 0600-compatible permissions",
    });
    return ok;
  } catch (error) {
    checks.push({
      name: "github-app-key",
      status: "fail",
      detail: error instanceof Error ? error.name : "error",
    });
    return false;
  }
}

async function checkStep<T>(
  checks: DoctorCheck[],
  name: string,
  step: () => Promise<T>,
  detail: string,
): Promise<T | null> {
  try {
    const value = await step();
    checks.push({ name, status: "pass", detail });
    return value;
  } catch (error) {
    checks.push({
      name,
      status: "fail",
      detail: error instanceof Error ? error.name : "error",
    });
    return null;
  }
}

async function repoNames(
  config: Config,
  deps: DoctorDeps,
): Promise<{ names: string[]; failures: { path: string; detail: string }[] }> {
  const failures: { path: string; detail: string }[] = [];
  const configured = deps.repoNames
    ? await deps.repoNames(config)
    : await Promise.all(
        config.repos.map(async (repo) => {
          try {
            return parseGithubOrigin(await remoteOrigin(repo.path));
          } catch (error) {
            failures.push({ path: repo.path, detail: bound(message(error)) });
            return null;
          }
        }),
      );
  const names = [
    ...configured.filter((name): name is string => !!name),
    ...Object.keys(config.github.installations),
  ];
  return { names: [...new Set(names.map((name) => name.toLowerCase()))].sort(), failures };
}

async function remoteOrigin(path: string): Promise<string> {
  const proc = Bun.spawn(["git", "config", "--get", "remote.origin.url"], {
    cwd: expandPath(path),
    env: sanitizedChildEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code) throw new Error((stderr || stdout).trim() || "remote origin not found");
  return stdout.trim();
}
async function checkTool(
  checks: DoctorCheck[],
  name: string,
  run: NonNullable<DoctorDeps["gh"]>,
  args: string[],
  failAs: Status,
) {
  try {
    const result = await run(args);
    checks.push({ name, status: result.ok ? "pass" : failAs, detail: result.detail });
  } catch (error) {
    checks.push({ name, status: failAs, detail: message(error) });
  }
}
async function checkRunner(
  checks: DoctorCheck[],
  config: Config,
  check: NonNullable<DoctorDeps["runnerCheck"]>,
) {
  try {
    const result = await check(config);
    checks.push({ name: "runner", status: result.ok ? "pass" : "fail", detail: result.detail });
  } catch (error) {
    checks.push({ name: "runner", status: "fail", detail: message(error) });
  }
}
async function checkHindsight(
  checks: DoctorCheck[],
  config: Config,
  check: NonNullable<DoctorDeps["hindsightCheck"]>,
) {
  if (!config.hindsight.enabled) {
    checks.push({ name: "hindsight", status: "warn", detail: "disabled" });
    return;
  }
  try {
    const result = await check(config);
    checks.push({ name: "hindsight", status: result.ok ? "pass" : "warn", detail: result.detail });
  } catch (error) {
    checks.push({ name: "hindsight", status: "warn", detail: message(error) });
  }
}
async function checkLaunchd(checks: DoctorCheck[], path = defaultPlistPath()) {
  try {
    const plist = await readFile(path, "utf8");
    checks.push({
      name: "launchd",
      status: plist.includes("<key>PATH</key>") ? "pass" : "warn",
      detail: plist.includes("<key>PATH</key>") ? "PATH captured" : "PATH missing",
    });
  } catch {
    checks.push({ name: "launchd", status: "warn", detail: "not installed" });
  }
}
async function checkAccounting(checks: DoctorCheck[], deps: DoctorDeps): Promise<RunAccounting | null> {
  let db: Pick<StateDb, "runAccounting" | "close"> &
    Partial<Pick<StateDb, "inFlightRuns" | "pruneChunkResults">>;
  try {
    db = deps.state ?? (await (deps.stateOpen ?? StateDb.open)());
  } catch (error) {
    checks.push({ name: "accounting", status: "warn", detail: message(error) });
    return null;
  }
  try {
    const accounting = db.runAccounting();
    const pruned = db.pruneChunkResults?.();
    if (pruned !== undefined)
      checks.push({
        name: "chunk-cache",
        status: "pass",
        detail: `pruned ${pruned} expired result${pruned === 1 ? "" : "s"}`,
      });
    checks.push({
      name: "accounting",
      status: "pass",
      detail: `7d runs: ${accounting.count}, completed: ${accounting.completed}, cost: ${cost(accounting)}, verifier reused: ${accounting.verifier_reused ?? 0}`,
    });
    for (const run of db.inFlightRuns?.() ?? []) {
      checks.push({
        name: `in-flight:${run.id}`,
        status: run.stalled ? "warn" : "pass",
        detail: renderInFlightRun(run),
      });
    }
    let orphans: string[];
    try {
      orphans = await worktreeCandidates(deps.tempDir ?? tmpdir());
    } catch (error) {
      checks.push({
        name: "orphan-worktrees",
        status: "warn",
        detail: `candidate discovery failed: ${message(error)}`,
      });
      return accounting;
    }
    if (orphans.length > 0) {
      checks.push({
        name: "orphan-worktrees",
        status: "warn",
        detail: `candidates: ${orphans.join(", ")}; run revu prune --dry-run, then revu prune`,
      });
    }
    return accounting;
  } catch (error) {
    checks.push({ name: "accounting", status: "warn", detail: message(error) });
    return null;
  } finally {
    if (!deps.state) db.close();
  }
}
async function defaultGh(args: string[]) {
  const proc = Bun.spawn(["gh", ...args], { env: sanitizedChildEnv(), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { ok: code === 0, detail: (stderr || stdout || "ok").trim() };
}
async function defaultRunnerCheck(config: Config) {
  return createRunner(config).check();
}
async function defaultHindsightCheck(config: Config) {
  return new HindsightClient({
    baseUrl: config.hindsight.url,
    reviewBankId: renderReviewBank(config.hindsight.bank_template, "revu/doctor"),
  }).check();
}
function render(checks: DoctorCheck[], accounting: RunAccounting | null, statePath: string | null): string {
  const lines = checks.map((c) => `[${c.status}] ${c.name}: ${c.detail}`);
  if (accounting)
    lines.push(
      `runs 7d: ${accounting.count} (completed ${accounting.completed}), cost ${cost(accounting)}, findings ${accounting.findings}, verifier reused ${accounting.verifier_reused ?? 0}`,
    );
  if (statePath) lines.push(`state: ${statePath}`);
  return lines.join("\n");
}

function cost(accounting: RunAccounting): string {
  return `${accounting.cost_complete === false ? "≥ " : ""}$${(accounting.cost_usd ?? 0).toFixed(2)}`;
}
function renderInFlightRun(run: InFlightRun): string {
  const progress = run.planned > 0 ? `${run.completed}/${run.planned}` : `${run.completed}`;
  const stalled = run.stalled ? "; stalled" : "";
  return `${run.repo} ${run.mode} progress ${progress}, age ${duration(run.age_ms)}, updated ${duration(run.updated_age_ms)}${stalled}`;
}
function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.round(minutes / 60)}h`;
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function bound(value: string): string {
  return value.length > 300 ? `${value.slice(0, 297)}...` : value;
}
