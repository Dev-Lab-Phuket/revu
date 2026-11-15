import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type Config, loadConfig } from "../config.ts";
import { CodexAuth, CodexAuthInterruptedError } from "../runner/codex-auth.ts";
import { CODEX_ROTATION_WARNING, assertCodexAuthorizationUrl } from "../runner/codex-capabilities.ts";
import { CodexCredentialStore, assertCodexOwnerLocal } from "../runner/codex-credentials.ts";
import {
  CodexLoginFailure,
  type CodexLoginFailureCategory,
  CodexOAuthCancelled,
  type CodexOAuthUI,
} from "../runner/codex-isolation.ts";
import {
  type CodexExecutionContext,
  CodexStoreSelectionError,
  configuredCodexStores,
  selectCodexStore,
} from "../runner/codex-route.ts";

/** Detect only real repository roots; an arbitrary CWD can be the owner's home. */
export function authRepositoryRoots(config: Config | undefined): string[] {
  const roots = config?.repos.map((repo) => repo.path) ?? [];
  let current = realpathSync(process.cwd());
  for (;;) {
    if (existsSync(join(current, ".git"))) return [...roots, current];
    const parent = dirname(current);
    if (parent === current) return roots;
    current = parent;
  }
}

/** Host-trusted paths only; no repository/environment credential discovery. */
export function createDefaultCodexAuth(
  options: {
    home?: string | undefined;
    repositoryRoots?: readonly string[];
    authFile?: string | undefined;
    context?: CodexExecutionContext;
  } = {},
): CodexAuth {
  const context = options.context ?? { kind: "owner-local" };
  assertCodexOwnerLocal(context);
  const home = realpathSync(options.home ?? homedir());
  const store = new CodexCredentialStore({
    home,
    // G1 has an unlocked writer restricted to auth/openai-codex.json.
    // Never share its namespace or import/migrate its credentials.
    authFile: options.authFile ?? join(home, ".config", "revu", "auth-owner", "openai-codex.json"),
    repositoryRoots: options.repositoryRoots ?? [],
    context,
  });
  // Refuse unsafe metadata before interactive SDK work, without parsing corrupt
  // credentials that an explicit login/logout must be able to replace/remove.
  if (store.prepare(false)) store.checkPrivateFile(store.path);
  return new CodexAuth(store, context);
}
export function codexStatusText(status: ReturnType<CodexAuth["status"]>, now = Date.now()): string {
  if (!status.loggedIn) return "openai-codex: not logged in (optional; API reviews are unaffected)";
  const expiry = status.expires;
  if (expiry === undefined) throw new Error("Missing credential expiry");
  const date = new Date(expiry);
  const rendered = Number.isNaN(date.getTime()) ? "outside supported date range" : date.toISOString();
  return `openai-codex: logged in; expiry ${rendered} (${expiry <= now ? "expired" : "valid"})${status.accountId ? `; account …${status.accountId.slice(-4)}` : ""}; permissions owned 0700 directory / 0600 file`;
}
export const CODEX_STORAGE_DIAGNOSTIC =
  "Codex auth storage unavailable or unsafe; verify ownership, a private directory (0700; chmod 700) and single-link regular file (0600; chmod 600); no symlinks or repository paths";
const CODEX_LOGIN_RETRY = "Retry revu auth login openai-codex in an interactive owner terminal";
const CODEX_LOGIN_GENERIC = `Codex login failed; ${CODEX_LOGIN_RETRY}`;
const CODEX_LOGIN_MESSAGES = {
  "callback-host": `Codex login failed at callback-host preflight; ${CODEX_LOGIN_RETRY}`,
  "worker-start": `Codex login failed at worker-start; ${CODEX_LOGIN_RETRY}`,
  "sdk-initialization": `Codex login failed at sdk-initialization before authorization handoff; ${CODEX_LOGIN_RETRY}`,
  "authorization-handoff": `Codex login failed at authorization-handoff; ${CODEX_LOGIN_RETRY}`,
  "oauth-completion": `Codex login failed at oauth-completion; ${CODEX_LOGIN_RETRY}`,
  "browser-handoff": `Codex login failed at browser-handoff; ${CODEX_LOGIN_RETRY}`,
  "owner-input": `Codex login failed at owner-input; ${CODEX_LOGIN_RETRY}`,
  protocol: `Codex login failed at worker protocol/execution; ${CODEX_LOGIN_RETRY}`,
  timeout: `Codex login timed out; ${CODEX_LOGIN_RETRY}`,
  "store-lock": `Codex login failed at store-lock operation; ${CODEX_STORAGE_DIAGNOSTIC}`,
  "storage-save": `Codex login failed at storage-save; ${CODEX_STORAGE_DIAGNOSTIC}`,
} satisfies Record<CodexLoginFailureCategory, string>;
function codexLoginDiagnostic(error: unknown): string {
  // Selection failures precede OAuth. Only fixed native diagnostics are safe:
  // neither a matching name nor arbitrary text on a typed error is trusted.
  if (error instanceof CodexStoreSelectionError) {
    const message = [
      "Unknown openai-codex endpoint; select a trusted configured --endpoint",
      "Multiple Codex auth stores configured; select --endpoint for login/logout",
      "Codex auth_file must be an absolute host-trusted path or ~/ path",
      "Codex auth_file uses an unsafe or reserved path; explicitly configure a private host-owned store such as ~/.config/revu/auth-owner/openai-codex.json outside repositories and Codex/Pi locations; the unlocked G1 auth/ namespace is refused and never migrated",
    ].find((message) => message === error.message);
    return message ?? CODEX_LOGIN_GENERIC;
  }
  if (error instanceof CodexLoginFailure) {
    const message = CODEX_LOGIN_MESSAGES[error.category];
    return typeof message === "string" ? message : CODEX_LOGIN_GENERIC;
  }
  if (error instanceof CodexOAuthCancelled || error instanceof CodexAuthInterruptedError)
    return `Codex login interrupted (cancellation, deadline or lock wait); ${CODEX_LOGIN_RETRY}`;
  return CODEX_LOGIN_GENERIC;
}
export interface AuthCommandDeps {
  auth?: CodexAuth;
  authFactory?: (authFile?: string) => CodexAuth;
  config?: Config;
  configPath?: string | undefined;
  endpoint?: string | undefined;
  home?: string;
  /** Host-owned only. Not a CLI or configuration flag. */
  context?: CodexExecutionContext;
  stdout?: (line: string) => void;
  interactive?: boolean;
  ci?: boolean;
  ui?: CodexOAuthUI;
}
export async function runAuthCommand(
  command: "login" | "status" | "logout",
  provider: string | undefined,
  deps: AuthCommandDeps = {},
): Promise<{ ok: boolean; text: string }> {
  const output = deps.stdout ?? console.log;
  const finish = (ok: boolean, text: string) => {
    output(text);
    return { ok, text };
  };
  if (provider !== undefined && provider !== "openai-codex")
    return finish(false, "Unknown auth provider; supported provider: openai-codex");
  if (command !== "status" && !provider)
    return finish(false, "Auth login/logout requires provider openai-codex");
  if (
    command === "login" &&
    (!(deps.interactive ?? (process.stdin.isTTY && process.stdout.isTTY)) ||
      (deps.ci ?? Boolean(process.env.CI)))
  )
    return finish(false, "Codex login requires an interactive owner terminal outside CI");
  let auth: CodexAuth;
  try {
    const context = deps.context ?? { kind: "owner-local" };
    assertCodexOwnerLocal(context);
    const config =
      deps.config ?? (!deps.auth && !deps.authFactory ? await loadConfig(deps.configPath) : undefined);
    const stores = config ? configuredCodexStores(config, context, deps.home, deps.endpoint) : [];
    const selected =
      command === "status" && !deps.endpoint ? undefined : selectCodexStore(stores, deps.endpoint);
    const create = (authFile?: string) =>
      deps.auth ??
      (deps.authFactory
        ? deps.authFactory(authFile)
        : createDefaultCodexAuth({
            authFile,
            home: deps.home,
            context,
            repositoryRoots: authRepositoryRoots(config),
          }));
    if (command === "status" && stores.length && !deps.endpoint) {
      const texts: string[] = [];
      let ok = true;
      for (const store of stores) {
        try {
          if (store.error) throw store.error;
          texts.push(`[${store.endpoints.join(", ")}] ${codexStatusText(create(store.authFile).status())}`);
        } catch {
          ok = false;
          texts.push(`[${store.endpoints.join(", ")}] ${CODEX_STORAGE_DIAGNOSTIC}`);
        }
      }
      return finish(ok, texts.join("\n"));
    }
    auth = create(selected?.authFile);
  } catch (error) {
    return finish(
      false,
      command === "login"
        ? codexLoginDiagnostic(error)
        : error instanceof CodexStoreSelectionError
          ? error.message
          : CODEX_STORAGE_DIAGNOSTIC,
    );
  }
  try {
    if (command === "status") return finish(true, codexStatusText(auth.status()));
    if (command === "login") {
      output(CODEX_ROTATION_WARNING);
      await auth.login(deps.ui ?? ownerCodexUI());
      return finish(
        true,
        "openai-codex: login saved (owner-local subscription transport; entitlement/backend acceptance unverified)",
      );
    }
    await auth.logout();
    return finish(true, "openai-codex: logged out");
  } catch (error) {
    return finish(
      false,
      command === "login"
        ? codexLoginDiagnostic(error)
        : command === "status"
          ? CODEX_STORAGE_DIAGNOSTIC
          : `Codex authentication failed or cancelled; verify private storage permissions and retry revu auth ${command} openai-codex`,
    );
  }
}
/** Browser handoff only, never print sensitive URLs/codes into captured CLI output. */
function ownerCodexUI(): CodexOAuthUI {
  return {
    interactive: true,
    async authorize(url, { signal }) {
      assertCodexAuthorizationUrl(url);
      if (signal.aborted) return;
      const args =
        process.platform === "darwin"
          ? ["open", url]
          : process.platform === "win32"
            ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
            : ["xdg-open", url];
      const child = Bun.spawn(args, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      const cancel = () => child.kill();
      signal.addEventListener("abort", cancel, { once: true });
      try {
        if ((await child.exited) !== 0) throw new Error("Browser unavailable");
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
    readCode({ signal }) {
      const input = process.stdin;
      if (!input.isTTY || !process.stdout.isTTY) return Promise.reject(new Error("Owner terminal required"));
      process.stdout.write(
        "If browser callback is unavailable, paste the authorization code/redirect here (hidden), then Enter: ",
      );
      return new Promise((resolve, reject) => {
        let value = "";
        const wasRaw = input.isRaw;
        const wasFlowing = input.readableFlowing === true;
        const finish = (ok: boolean) => {
          input.removeListener("data", data);
          signal.removeEventListener("abort", cancel);
          input.setRawMode(wasRaw);
          // Inactive (null) stdin must not stay resumed and keep the CLI alive.
          if (!wasFlowing) input.pause();
          process.stdout.write("\n");
          if (ok) resolve(value);
          else reject(new Error("Owner input cancelled"));
          value = "";
        };
        const cancel = () => finish(false);
        const data = (chunk: Buffer) => {
          for (const char of chunk.toString("utf8")) {
            if (char === "\u0003") {
              finish(false);
              return;
            }
            if (char === "\r" || char === "\n") {
              finish(true);
              return;
            }
            if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
            else value += char;
            if (Buffer.byteLength(value) > 8192) {
              finish(false);
              return;
            }
          }
        };
        input.setRawMode(true);
        input.on("data", data);
        input.resume();
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
      });
    },
  };
}
