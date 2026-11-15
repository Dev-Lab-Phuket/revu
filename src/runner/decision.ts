import { normalizeLayaAnswers, toLayaQuestion } from "./laya-protocol.ts";

export type DecisionQuestion = {
  type: "noul" | "choice" | "score";
  instructions: string;
  criteria?: Record<string, string>;
};

export interface DecisionResult {
  answers: Record<string, unknown>;
  latency_ms: number;
  model?: string;
  input_tokens?: number;
  truncated?: boolean;
  unavailable_reason?: string;
}

export interface DecisionClient {
  readonly model: string;
  decide(
    state: Record<string, unknown>,
    questions: Record<string, DecisionQuestion>,
    signal?: AbortSignal,
  ): Promise<DecisionResult | null>;
  close?(): Promise<void>;
}

export interface LayaHttpDecisionOptions {
  url: string;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  warn?: (message: string) => void;
}

export function isLoopbackDecisionUrl(value: string): boolean {
  if (!/^http:\/\/(?:127(?:\.(?:0|[1-9]\d{0,2})){3}|\[::1\])(?::\d+)?(?:[\/?#]|$)/.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "http:" &&
      !url.username &&
      !url.password &&
      (url.hostname === "[::1]" || /^127(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(url.hostname))
    );
  } catch {
    return false;
  }
}

export class LayaHttpDecisionClient implements DecisionClient {
  #model = "laya-http";
  #health: Promise<string | null> | undefined;
  #broken = false;
  #inFlight = 0;
  #waiters: {
    resolve: (owned: boolean) => void;
    signal?: AbortSignal | undefined;
    abort?: (() => void) | undefined;
  }[] = [];
  #lastWarning = Number.NEGATIVE_INFINITY;
  readonly #url: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => number;
  readonly #warn: (message: string) => void;

  constructor(options: LayaHttpDecisionOptions) {
    this.#url = options.url;
    this.#timeoutMs = options.timeoutMs ?? 1500;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.#warn = options.warn ?? (() => {});
  }

  get model(): string {
    return this.#model;
  }

  async decide(
    state: Record<string, unknown>,
    questions: Record<string, DecisionQuestion>,
    signal?: AbortSignal,
  ): Promise<DecisionResult | null> {
    if (
      this.#broken ||
      !isLoopbackDecisionUrl(this.#url) ||
      signal?.aborted ||
      !(await this.#acquire(signal))
    )
      return null;
    const started = this.#now();
    try {
      const model = await this.#healthModel();
      if (!model || signal?.aborted) return null;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.#timeoutMs);
      const abort = () => controller.abort();
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) controller.abort();
      try {
        const response = await this.#fetch(new URL("/route", this.#url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            state,
            questions: Object.fromEntries(
              Object.entries(questions).map(([id, definition]) => [id, toLayaQuestion(definition)]),
            ),
          }),
          signal: controller.signal,
          redirect: "error",
        });
        if (!response.ok) return null;
        const answers = normalizeLayaAnswers(await response.json().catch(() => null), questions);
        return answers ? { answers, latency_ms: this.#now() - started, model } : null;
      } catch (error) {
        if (!signal?.aborted) this.#break(error, controller.signal.aborted);
        return null;
      } finally {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
      }
    } finally {
      this.#release();
    }
  }

  #healthModel(): Promise<string | null> {
    if (this.#health) return this.#health;
    this.#health = (async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.#timeoutMs);
      try {
        const response = await this.#fetch(new URL("/health", this.#url), {
          method: "GET",
          redirect: "error",
          signal: controller.signal,
        });
        const body = response.ok ? await response.json().catch(() => null) : null;
        const model = healthModel(body);
        if (!model) throw new Error("invalid decision backend health response");
        this.#model = model;
        return model;
      } catch (error) {
        this.#break(error, controller.signal.aborted);
        return null;
      } finally {
        clearTimeout(timeout);
      }
    })();
    return this.#health;
  }

  #break(_error: unknown, timedOut: boolean): void {
    this.#broken = true;
    for (const waiter of this.#waiters.splice(0)) {
      if (waiter.abort) waiter.signal?.removeEventListener("abort", waiter.abort);
      waiter.resolve(false);
    }
    if (this.#now() - this.#lastWarning >= 60_000) {
      this.#lastWarning = this.#now();
      this.#warn(timedOut ? "decision backend timed out" : "decision backend unavailable");
    }
  }

  #acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (this.#inFlight < 4) {
      this.#inFlight++;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const waiter = {
        resolve,
        ...(signal ? { signal } : {}),
        abort: undefined as (() => void) | undefined,
      };
      waiter.abort = () => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        resolve(false);
      };
      signal?.addEventListener("abort", waiter.abort, { once: true });
      if (signal?.aborted) waiter.abort();
      else this.#waiters.push(waiter);
    });
  }

  #release(): void {
    this.#inFlight--;
    if (this.#broken) return;
    const waiter = this.#waiters.shift();
    if (waiter) {
      if (waiter.abort) waiter.signal?.removeEventListener("abort", waiter.abort);
      this.#inFlight++;
      waiter.resolve(true);
    }
  }
}

function healthModel(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const health = body as { model?: unknown; ok?: unknown };
  if (health.ok === false) return;
  return typeof health.model === "string" && health.model.trim() ? health.model.trim() : undefined;
}
