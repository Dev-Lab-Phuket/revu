import { homedir } from "node:os";
import { resolve } from "node:path";
import { isMainThread } from "node:worker_threads";
import type { OAuthCredentials } from "@mariozechner/pi-ai/oauth";
import { atomicAuth, authPath, inventory, readAuth, validateAuth } from "./auth.ts";
import { questionRows, redactEvidence } from "./evidence.ts";
import { isolatedOAuth } from "./oauth-isolation.ts";
import { runCheck } from "./run-check.ts";
import { loadSdk, runtimeVersions } from "./runtime.ts";
import type { ProbeSdk } from "./runtime.ts";

export async function main(
  args: string[],
  deps: {
    loadSdk?: () => Promise<ProbeSdk>;
    output?: (text: string) => void;
    home?: string;
    persistAuth?: (path: string, credentials: OAuthCredentials) => Promise<void>;
    onSdkLoaded?: () => void;
  } = {},
): Promise<number> {
  const output = deps.output ?? console.log;
  const home = deps.home ?? homedir();
  const help =
    "Manual G1.3: --help | --offline | --live --owner-confirm --auth-file <revu-owned path> (--model <registry id> | --custom-model <owner id>) [--sample2 | --turn2] | --login --owner-confirm --auth-file <revu-owned path> | --refresh-once --owner-confirm --auth-file <revu-owned path> | --owner-observation --owner-confirm --phase <post-login|post-refresh> --clients-status <unchanged|signed-out|unknown> [--baseline-status <unchanged|signed-out|unknown> (post-refresh only)]. Login opens a browser; refresh requires naturally expired revu credentials and runs once, never implicitly. Default finalizer changes prefix; --turn2 is a separate stable-tool continuation. Offline no auth/requests. Live <=8 physical attempts, <=60s/request, <=10min wall. OAuth login timeout 5min; refresh timeout 60s; parent atomic persistence completes before termination. Backend facts unknown until owner probes.";
  if (!args.length || (args.length === 1 && args[0] === "--help")) {
    output(JSON.stringify({ help, runtime: await runtimeVersions("not-loaded") }));
    return 0;
  }
  const usageError = async () => {
    output(
      JSON.stringify({
        diagnostic: "Invalid integration-check arguments.",
        help,
        runtime: await runtimeVersions("not-loaded"),
      }),
    );
    return 2;
  };
  const value = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const values = new Set([
    "--auth-file",
    "--model",
    "--custom-model",
    "--clients-status",
    "--phase",
    "--baseline-status",
  ]);
  const modes = ["--offline", "--live", "--login", "--refresh-once", "--owner-observation"];
  const known = new Set([...modes, ...values, "--owner-confirm", "--sample2", "--turn2"]);
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (!known.has(arg) || seen.has(arg)) {
      return await usageError();
    }
    seen.add(arg);
    if (values.has(arg)) {
      if (!args[index + 1] || args[index + 1]?.startsWith("--")) {
        return await usageError();
      }
      index++;
    }
  }
  const mode = modes.find((entry) => seen.has(entry));
  const offline = mode === "--offline";
  const authMode = mode === "--login" || mode === "--refresh-once";
  const path = value("--auth-file");
  const model = value("--model") ?? value("--custom-model");
  const allowed = new Set(
    mode === "--live"
      ? [mode, "--owner-confirm", "--auth-file", "--model", "--custom-model", "--sample2", "--turn2"]
      : authMode
        ? [mode, "--owner-confirm", "--auth-file"]
        : mode === "--owner-observation"
          ? [mode, "--owner-confirm", "--phase", "--clients-status", "--baseline-status"]
          : ["--offline"],
  );
  if (
    modes.filter((entry) => seen.has(entry)).length !== 1 ||
    [...seen].some((entry) => !allowed.has(entry)) ||
    (!offline && !seen.has("--owner-confirm")) ||
    ((authMode || mode === "--live") && (!path || resolve(path) !== resolve(authPath(home)))) ||
    (mode === "--live" &&
      (!model ||
        (seen.has("--model") && seen.has("--custom-model")) ||
        (seen.has("--sample2") && seen.has("--turn2"))))
  ) {
    return await usageError();
  }
  const sdkLoader = deps.loadSdk ?? loadSdk;
  const sdkSource = sdkLoader === loadSdk ? "installed" : "injected";
  let sdkLoaded = false;
  try {
    if (mode === "--owner-observation") {
      const observation = value("--clients-status");
      const phase = value("--phase");
      const baseline = value("--baseline-status");
      const statuses = ["unchanged", "signed-out", "unknown"];
      if (
        !["post-login", "post-refresh"].includes(phase ?? "") ||
        !statuses.includes(observation ?? "") ||
        (phase === "post-login" && baseline !== undefined) ||
        (baseline !== undefined && !statuses.includes(baseline))
      ) {
        return await usageError();
      }
      const rows = questionRows();
      const row = rows[8];
      if (row) {
        row.method = "owner";
        if (phase === "post-login") {
          row.status = "unknown";
          row.answer = `Post-login/pre-refresh baseline: owner reports other clients ${observation} after revu login; any sign-out here is attributed to login, not refresh. Refresh rotation impact unknown until a post-refresh observation with an unchanged baseline.`;
          row.evidence = {
            phase,
            event: "login",
            observation,
            loginAttribution:
              observation === "signed-out"
                ? "sign-out-followed-login"
                : observation === "unchanged"
                  ? "no-sign-out-after-login"
                  : "unknown",
            refreshAttribution: "unknown",
            baselineOnly: true,
            attestationOnly: true,
            causalityVerified: false,
          };
        } else {
          const observed = baseline === "unchanged" && observation !== "unknown";
          const refreshAttribution = observed
            ? observation === "signed-out"
              ? "sign-out-followed-refresh"
              : "no-sign-out-after-refresh"
            : "unknown";
          const reason =
            baseline === undefined
              ? "no baseline"
              : baseline === "signed-out"
                ? "baseline signed-out (sign-out predates refresh)"
                : baseline === "unknown"
                  ? "baseline unknown"
                  : "post-refresh status unknown";
          row.status = observed ? "observed" : "unknown";
          row.answer = observed
            ? `Owner reports other clients ${observation} after revu refresh: temporal correlation with a signed-in post-login baseline; causality and session sharing unverified.`
            : `Refresh rotation impact unknown: ${reason}; owner reports post-refresh status ${observation}; causality and session sharing unverified.`;
          row.evidence = {
            phase,
            event: "refresh",
            observation,
            baseline: baseline ?? null,
            refreshAttribution,
            attestationOnly: true,
            causalityVerified: false,
          };
        }
      }
      output(JSON.stringify({ runtime: await runtimeVersions("not-loaded"), rows }));
      return 0;
    }
    // SDK OAuth has no cancellation API. Isolate the real owner operation so
    // timeout/interrupt terminates its fetch and loopback server, not just a Promise.
    if (authMode && !deps.loadSdk && isMainThread)
      return await isolatedOAuth(args, output, {
        home,
        ...(deps.persistAuth ? { persistAuth: deps.persistAuth } : {}),
      });
    const sdk = await sdkLoader();
    sdkLoaded = true;
    deps.onSdkLoaded?.();
    if (offline) {
      output(
        JSON.stringify({
          runtime: await runtimeVersions(sdkSource),
          rows: questionRows(),
          inventory: inventory(),
          modelsKnown: sdk.getModels().length,
        }),
      );
      return 0;
    }
    if (!path) return 2;
    if (authMode) {
      let credentials: OAuthCredentials;
      let expiryDeltaMs: number | null = null;
      if (mode === "--login") {
        if (!sdk.login) throw new Error("login unavailable");
        credentials = validateAuth(await sdk.login());
      } else {
        const prior = await readAuth(path, home);
        // getOAuthApiKey refreshes only after natural expiry. Never falsify expiry
        // or clone another client token family just to induce rotation.
        if (prior.expires > Date.now() || !sdk.refresh) throw new Error("wait for natural revu token expiry");
        credentials = validateAuth(await sdk.refresh(prior));
        expiryDeltaMs = credentials.expires - prior.expires;
      }
      await (deps.persistAuth ?? ((path, credentials) => atomicAuth(path, credentials, home)))(
        path,
        credentials,
      );
      const versions = await runtimeVersions(sdkSource);
      const oauth = {
        operation: mode === "--login" ? "loginOpenAICodex" : "getOAuthApiKey",
        context: isMainThread ? "main-thread" : "worker_thread",
        sdkSource,
        exercised: sdkSource === "installed",
      };
      const rows = questionRows();
      const runtime = rows[0];
      if (runtime) {
        runtime.method = oauth.exercised ? "live" : "source";
        runtime.status = oauth.exercised ? "observed" : "unknown";
        runtime.answer = oauth.exercised
          ? `${oauth.operation} completed under Bun ${versions.bun} in ${oauth.context}, observed pi-ai ${versions.piAiObserved ?? "unknown"}; other auth operation/compiled loading unverified.`
          : "Injected SDK seam completed; real pi-ai OAuth not exercised; runtime fields are metadata only.";
        runtime.evidence = {
          completed: true,
          refreshes: mode === "--refresh-once" ? 1 : 0,
          expiryDeltaMs,
          oauth,
        };
      }
      output(
        JSON.stringify(
          redactEvidence(
            {
              runtime: versions,
              rows,
              inventory: inventory(),
              ownerChecklist:
                mode === "--login"
                  ? "Before any refresh, check only each already-signed-in Codex/pi client's own signed-in status; never open, copy or modify their credential files. Record the baseline with --owner-observation --owner-confirm --phase post-login --clients-status unchanged|signed-out|unknown. A sign-out now is attributed to login. Re-record the baseline after re-signing any client in."
                  : "Without re-signing clients in since the baseline, check each client's own status (no credential files; never open, copy or modify them) and record --owner-observation --owner-confirm --phase post-refresh --clients-status unchanged|signed-out|unknown --baseline-status <post-login value>. Without an unchanged baseline, refresh attribution stays unknown; no causality inferred.",
            },
            [credentials.access, credentials.refresh],
          ),
        ),
      );
      return 0;
    }
    if (!model) return 2;
    const credentials = await readAuth(path, home);
    const controller = new AbortController();
    const abort = () => controller.abort();
    process.once("SIGINT", abort);
    process.once("SIGTERM", abort);
    try {
      const report = await runCheck(sdk, {
        model,
        credentials,
        signal: controller.signal,
        customModel: seen.has("--custom-model"),
        mode: seen.has("--sample2") ? "samples" : seen.has("--turn2") ? "turn2" : "roundtrip",
      });
      // Preserve runCheck request evidence; top-level sdkSource identifies injected runs.
      output(
        JSON.stringify(
          redactEvidence({ ...report, runtime: await runtimeVersions(sdkSource) }, [
            credentials.access,
            credentials.refresh,
          ]),
        ),
      );
      return report.stop ? 3 : controller.signal.aborted ? 130 : 0;
    } finally {
      process.removeListener("SIGINT", abort);
      process.removeListener("SIGTERM", abort);
    }
  } catch {
    output(
      JSON.stringify({
        diagnostic: "Integration probe incomplete; SDK/auth details omitted for credential safety.",
        runtime: await runtimeVersions(sdkLoaded ? sdkSource : "not-loaded"),
      }),
    );
    return 2;
  }
}
