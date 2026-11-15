import type { DecisionClient, DecisionQuestion, DecisionResult } from "./decision.ts";
import { type LayaBundle, verifyLayaBundle } from "./laya-bundle.ts";
import { fromLayaAnswer, toLayaQuestion } from "./laya-protocol.ts";
import { COMPILED_ONNX_UNSUPPORTED, isCompiledBinary } from "./optional-module.ts";

export type LayaOnnxSession = {
  systemOne(
    state: unknown,
    questions: Record<string, unknown>,
  ): Promise<{ answers: Record<string, unknown>; usage?: { input_tokens?: number } }>;
  close?: () => Promise<void>;
};

export type LayaOnnxDecisionOptions = {
  modelDir: string;
  timeoutMs?: number;
  loadTimeoutMs?: number;
  threads?: number;
  warn?: (message: string) => void;
  now?: () => number;
  verifyBundle?: (dir: string) => Promise<LayaBundle | null>;
  load?: (dir: string, threads: number) => Promise<LayaOnnxSession>;
};

const UNAVAILABLE = "decision ONNX backend unavailable; verify ONNX bundle setup and SDK import";
const INFERENCE_TIMEOUT = "decision ONNX inference timed out";

type WaitResult<T> = { value: T | null; timedOut: boolean };

export class LayaOnnxDecisionClient implements DecisionClient {
  #model = "laya-onnx";
  #bundle: LayaBundle | undefined;
  #broken = false;
  #closed = false;
  #loading: Promise<LayaOnnxSession | null> | undefined;
  #session: LayaOnnxSession | undefined;
  #queue: Array<() => void> = [];
  #active = false;
  #sessionClosed = false;
  #lastWarning = Number.NEGATIVE_INFINITY;

  readonly #timeoutMs: number;
  readonly #loadTimeoutMs: number;
  readonly #now: () => number;
  readonly #warn: (message: string) => void;
  readonly #verify: (dir: string) => Promise<LayaBundle | null>;
  readonly #load: (dir: string, threads: number) => Promise<LayaOnnxSession>;
  readonly #dir: string;
  readonly #threads: number;

  constructor(options: LayaOnnxDecisionOptions) {
    this.#dir = options.modelDir.startsWith("~/")
      ? `${process.env.HOME ?? "~"}/${options.modelDir.slice(2)}`
      : options.modelDir;
    this.#threads = options.threads ?? 4;
    this.#timeoutMs = options.timeoutMs ?? 1500;
    this.#loadTimeoutMs = options.loadTimeoutMs ?? 60_000;
    this.#now = options.now ?? Date.now;
    this.#warn = options.warn ?? (() => {});
    this.#verify = options.verifyBundle ?? verifyLayaBundle;
    this.#load = options.load ?? loadLayaSdk;
  }

  get model(): string {
    return this.#model;
  }

  async decide(
    state: Record<string, unknown>,
    questions: Record<string, DecisionQuestion>,
    signal?: AbortSignal,
  ): Promise<DecisionResult | null> {
    if (this.#closed || this.#broken || signal?.aborted) return null;

    const { value: session } = await this.#wait(this.#getSession(), undefined, signal);
    if (!session || this.#closed || this.#broken || signal?.aborted) return null;

    const started = this.#now();
    if (!(await this.#acquire(signal, started))) return null;

    let release = true;
    try {
      if (this.#closed || signal?.aborted || this.#expired(started)) return null;
      const work = session.systemOne(
        state,
        Object.fromEntries(Object.entries(questions).map(([id, q]) => [id, toLayaQuestion(q)])),
      );
      const { value: raw, timedOut } = await this.#wait(work, this.#remaining(started), signal);
      if (!raw) {
        if (timedOut) this.#warnInferenceTimeout();
        release = false;
        void work.then(
          () => this.#release(),
          () => this.#release(),
        );
        return null;
      }
      if (this.#closed || signal?.aborted || this.#expired(started)) return null;

      const answers: Record<string, unknown> = {};
      for (const [id, question] of Object.entries(questions)) {
        const answer = fromLayaAnswer(question, raw.answers[id]);
        if (!answer) return this.#break();
        answers[id] = answer;
      }
      const input_tokens = raw.usage?.input_tokens;
      const truncated =
        typeof input_tokens === "number" &&
        input_tokens >= (this.#bundle?.max_len ?? Number.POSITIVE_INFINITY) - 8;
      return {
        answers,
        latency_ms: this.#now() - started,
        model: this.#model,
        ...(typeof input_tokens === "number" ? { input_tokens, truncated } : {}),
      };
    } catch {
      return this.#break();
    } finally {
      if (release) this.#release();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#broken = true;
    for (const wake of this.#queue.splice(0)) wake();
    if (!this.#active && this.#session) await this.#closeSession(this.#session);
  }

  async #getSession(): Promise<LayaOnnxSession | null> {
    if (this.#session) return this.#session;
    if (!this.#loading) this.#loading = this.#start();
    return this.#loading;
  }

  async #start(): Promise<LayaOnnxSession | null> {
    const bundle = await this.#verify(this.#dir);
    if (!bundle || this.#closed) return this.#break();
    const loading = this.#load(bundle.dir, this.#threads);
    try {
      const { value: session } = await this.#wait(loading, this.#loadTimeoutMs);
      if (!session || this.#closed) {
        void loading.then(
          (late) => this.#closeSession(late).catch(() => {}),
          () => {},
        );
        return this.#break();
      }
      this.#bundle = bundle;
      this.#model = bundle.model_id;
      this.#session = session;
      return session;
    } catch {
      void loading.then(
        (late) => this.#closeSession(late).catch(() => {}),
        () => {},
      );
      return this.#break();
    }
  }

  #break(): null {
    if (!this.#broken) this.#warn(UNAVAILABLE);
    this.#broken = true;
    for (const wake of this.#queue.splice(0)) wake();
    return null;
  }

  #warnInferenceTimeout(): void {
    if (this.#now() - this.#lastWarning < 60_000) return;
    this.#lastWarning = this.#now();
    this.#warn(INFERENCE_TIMEOUT);
  }

  async #acquire(signal: AbortSignal | undefined, started: number): Promise<boolean> {
    if (!this.#active) {
      this.#active = true;
      return true;
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", abort);
        clearTimeout(timer);
        const index = this.#queue.indexOf(wake);
        if (index >= 0) this.#queue.splice(index, 1);
        if (ok) this.#active = true;
        resolve(ok);
      };
      const wake = () => {
        const ok = !this.#broken && !this.#closed && !signal?.aborted && !this.#expired(started);
        finish(ok);
        if (!ok && !this.#active) this.#release();
      };
      const abort = () => finish(false);
      const timer = setTimeout(() => finish(false), this.#remaining(started));
      signal?.addEventListener("abort", abort, { once: true });
      this.#queue.push(wake);
    });
  }

  #release(): void {
    this.#active = false;
    if (this.#closed && this.#session) {
      void this.#closeSession(this.#session).catch(() => {});
      return;
    }
    this.#queue.shift()?.();
  }

  #closeSession(session: LayaOnnxSession): Promise<void> {
    if (this.#sessionClosed) return Promise.resolve();
    this.#sessionClosed = true;
    try {
      return session.close?.() ?? Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  #wait<T>(work: Promise<T>, ms?: number, signal?: AbortSignal): Promise<WaitResult<T>> {
    return new Promise((resolve, reject) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: T | null, timedOut = false, error?: unknown) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve({ value, timedOut });
      };
      const abort = () => finish(null);
      if (ms !== undefined) timer = setTimeout(() => finish(null, true), Math.max(0, ms));
      signal?.addEventListener("abort", abort, { once: true });
      void work.then(
        (value) => finish(value),
        (error) => finish(null, false, error),
      );
    });
  }

  #remaining(started: number): number {
    return Math.max(0, this.#timeoutMs - (this.#now() - started));
  }

  #expired(started: number): boolean {
    return this.#remaining(started) <= 0;
  }
}

export async function loadLayaSdk(
  dir: string,
  threads: number,
  compiled = isCompiledBinary(),
): Promise<LayaOnnxSession> {
  if (compiled) throw new Error(COMPILED_ONNX_UNSUPPORTED);
  const specifier = "@receptron/laya";
  const sdk = await import(specifier);
  const Laya = sdk.Laya as {
    load: (options: {
      modelDir: string;
      sessionOptions: { intraOpNumThreads: number };
    }) => Promise<LayaOnnxSession>;
  };
  if (!Laya?.load) throw new Error(`optional package ${specifier} has no Laya.load export`);
  try {
    return await Laya.load({ modelDir: dir, sessionOptions: { intraOpNumThreads: threads } });
  } catch (error) {
    throw new Error(`ONNX SDK load failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
