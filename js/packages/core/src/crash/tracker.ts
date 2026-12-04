import type { Logger } from "../types";
import { parseStack, type StackFrame } from "./stacktrace";

export type ErrorLevel = "fatal" | "error" | "warning" | "info" | "debug";

/** Something that happened before an error: a click, a request, a log line. */
export interface Breadcrumb {
  /** ISO time; set when the breadcrumb is added. */
  timestamp?: string;
  /** `default`, `navigation`, `http`, `user`, `error`, `debug`, `query`. */
  type?: string;
  /** What produced it: `ui.click`, `navigation`, `fetch`, `xhr`, `console`, `track`. */
  category?: string;
  message?: string;
  level?: ErrorLevel;
  data?: Record<string, unknown>;
}

export interface ExceptionValue {
  type: string;
  value: string;
  mechanism?: { type: string; handled: boolean; data?: Record<string, unknown> };
  stacktrace?: { frames: StackFrame[] };
}

/** The user the SDK knows; the one errors are counted for is the analytics user id. */
export interface ErrorUser {
  id?: string;
  email?: string;
  username?: string;
}

/** An error event as `POST /v1/events/error` takes it (a subset of Sentry's event). */
export interface ErrorReport {
  event_id: string;
  timestamp: string;
  level: ErrorLevel;
  platform: string;
  release?: string;
  dist?: string;
  environment?: string;
  server_name?: string;
  transaction?: string;
  /** Oldest cause first; the exception that was thrown last is the last entry. */
  exception?: ExceptionValue[];
  message?: string;
  breadcrumbs?: Breadcrumb[];
  contexts?: Record<string, Record<string, unknown>>;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  user?: ErrorUser;
  session_id?: string;
  fingerprint?: string[];
  sdk?: { name: string; version: string };
}

export interface CaptureOptions {
  level?: ErrorLevel;
  /** Whether the app caught the error itself. Default true for manual captures. */
  handled?: boolean;
  /** How the error was caught: `generic` (manual), `onerror`, `onunhandledrejection`, `express`, ... */
  mechanism?: string;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  contexts?: Record<string, Record<string, unknown>>;
  /** Overrides grouping; `{{ default }}` stands for the default grouping. */
  fingerprint?: string[];
  transaction?: string;
  /** The user of this error (a server handling many users); its id becomes the `X-User-Id`. */
  user?: ErrorUser;
}

export interface ErrorTrackerConfig {
  /** Public project write key. */
  projectKey: string;
  /** API origin. Default `https://api.iforevents.com`. */
  baseUrl?: string;
  /** `javascript` in browsers, `node` on servers. */
  platform?: string;
  /** The build, for example `shop@2.1.0`. Use the same value when uploading source maps. */
  release?: string;
  dist?: string;
  /** Default `production`. */
  environment?: string;
  /** Share of errors sent, 0 to 1. Default 1. */
  sampleRate?: number;
  /** Breadcrumbs kept and sent with each error. Default 50, at most 100. */
  maxBreadcrumbs?: number;
  /** Errors sent per minute at most, so a loop cannot flood the api. Default 30. */
  maxEventsPerMinute?: number;
  /** Errors whose `Type: message` matches are dropped. */
  ignoreErrors?: Array<string | RegExp>;
  /** Change or drop (return null) an event before it is sent. */
  beforeSend?: (event: ErrorReport, hint: { originalException?: unknown }) => ErrorReport | null | Promise<ErrorReport | null>;
  /** Change or drop (return null) a breadcrumb. */
  beforeBreadcrumb?: (breadcrumb: Breadcrumb) => Breadcrumb | null;
  /** The analytics user id (`X-User-Id`); the api integration's id by default. */
  userId?: () => string | null | undefined;
  /** Device, OS, browser, app and runtime contexts, read for every event. */
  contexts?: () => Record<string, Record<string, unknown>>;
  /** Transaction (route or screen) for every event, when the capture does not give one. */
  transaction?: () => string | undefined;
  /** The host name of a server. */
  serverName?: string;
  /** SDK name and version sent with every event. */
  sdk?: { name: string; version: string };
  timeout?: number;
  fetch?: typeof fetch;
  /** Value of the `User-Agent` header where the runtime allows it (servers). */
  userAgent?: string;
  debug?: boolean;
  logger?: Logger;
}

const DEFAULT_BASE_URL = "https://api.iforevents.com";
// Browsers cap keepalive bodies at 64 KB in total.
const KEEPALIVE_LIMIT = 60_000;
const MAX_CAUSES = 5;
const DUPLICATE_WINDOW_MS = 60_000;

/**
 * Captures errors and sends them to the error api, one event per request.
 * It keeps breadcrumbs, tags and the user, drops duplicates and errors over
 * the per-minute budget, honours the api's rate limit and records the
 * session starts that crash-free rates divide by. The platform packages
 * install the global handlers (window.onerror, process events).
 */
export class ErrorTracker {
  readonly config: ErrorTrackerConfig & { baseUrl: string; platform: string; environment: string };
  private readonly fetchImpl: typeof fetch;
  private readonly logger: Logger | null;
  private breadcrumbs: Breadcrumb[] = [];
  private tags: Record<string, string> = {};
  private extra: Record<string, unknown> = {};
  private contexts: Record<string, Record<string, unknown>> = {};
  private user: ErrorUser | null = null;
  private sessionId: string | null = null;
  private sessionSent = new Set<string>();
  private sentWindow: number[] = [];
  private blockedUntil = 0;
  private lastSignature: { signature: string; at: number } | null = null;
  private readonly seen = new WeakSet<object>();
  private pending = new Set<Promise<unknown>>();
  private enabled = true;

  constructor(config: ErrorTrackerConfig) {
    if (!config || typeof config.projectKey !== "string" || config.projectKey.trim() === "") {
      throw new Error("[iforevents] ErrorTracker needs a projectKey");
    }
    this.config = {
      ...config,
      baseUrl: (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, ""),
      platform: config.platform ?? "javascript",
      environment: config.environment || "production",
    };
    const f = config.fetch ?? (globalThis as { fetch?: typeof fetch }).fetch;
    if (typeof f !== "function") throw new Error("[iforevents] no fetch available; pass config.fetch");
    this.fetchImpl = f.bind(globalThis);
    this.logger = config.debug ? (config.logger ?? console) : null;
  }

  // --- scope --------------------------------------------------------------------

  /** Adds a breadcrumb; the oldest are dropped past `maxBreadcrumbs`. */
  addBreadcrumb(breadcrumb: Breadcrumb): void {
    if (!this.enabled) return;
    let crumb: Breadcrumb | null = { timestamp: new Date().toISOString(), ...breadcrumb };
    if (this.config.beforeBreadcrumb) {
      try {
        crumb = this.config.beforeBreadcrumb(crumb);
      } catch (error) {
        this.logger?.warn("[iforevents] beforeBreadcrumb failed", error);
      }
    }
    if (!crumb) return;
    if (crumb.message && crumb.message.length > 1000) crumb.message = crumb.message.slice(0, 1000) + "…";
    this.breadcrumbs.push(crumb);
    const max = Math.max(0, Math.min(100, this.config.maxBreadcrumbs ?? 50));
    if (this.breadcrumbs.length > max) this.breadcrumbs.splice(0, this.breadcrumbs.length - max);
  }

  clearBreadcrumbs(): void {
    this.breadcrumbs = [];
  }

  setTag(key: string, value: string): void {
    this.tags[key] = String(value);
  }

  setTags(tags: Record<string, string>): void {
    for (const [k, v] of Object.entries(tags)) this.setTag(k, v);
  }

  setExtra(key: string, value: unknown): void {
    this.extra[key] = value;
  }

  /** A named context (`app`, `device`, or your own); null removes it. */
  setContext(name: string, context: Record<string, unknown> | null): void {
    if (context === null) delete this.contexts[name];
    else this.contexts[name] = { ...context };
  }

  /** The user beyond the analytics id (email, username); null forgets it. */
  setUser(user: ErrorUser | null): void {
    this.user = user ? { ...user } : null;
  }

  /** Stops (false) or resumes capturing, for example until the user consents. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get currentSessionId(): string | null {
    return this.sessionId;
  }

  // --- sessions ------------------------------------------------------------------

  /** Tags later errors with a session id without recording a session start (see `startSession`). */
  useSession(sessionId: string): void {
    this.sessionId = sessionId;
  }

  /**
   * Starts (or continues) a session: every later error carries its id, and
   * the first call for an id records the session start that crash-free
   * rates divide by.
   */
  startSession(sessionId: string = this.sessionId ?? newEventId()): Promise<void> {
    this.sessionId = sessionId;
    if (!this.enabled || this.sessionSent.has(sessionId)) return Promise.resolve();
    this.sessionSent.add(sessionId);
    const body = { session_id: sessionId, release: this.config.release, environment: this.config.environment, platform: this.config.platform };
    return this.track(this.post("/v1/events/error/session", body, false).then(() => undefined));
  }

  // --- capture -------------------------------------------------------------------

  /** Sends an error (or anything thrown). Resolves with the event id, or null when it was not sent. */
  captureException(error: unknown, options: CaptureOptions = {}): Promise<string | null> {
    if (!this.enabled) return Promise.resolve(null);
    if (error !== null && typeof error === "object") {
      // The same object caught twice (middleware, then the process handler) is one error.
      if (this.seen.has(error)) return Promise.resolve(null);
      this.seen.add(error);
    }
    const handled = options.handled ?? true;
    const mechanism = { type: options.mechanism ?? "generic", handled };
    const event = this.baseEvent(options.level ?? "error", options);
    event.exception = exceptionsFrom(error, mechanism);
    return this.send(event, error);
  }

  /** Sends a message without an exception, `info` by default. */
  captureMessage(message: string, levelOrOptions: ErrorLevel | CaptureOptions = "info"): Promise<string | null> {
    if (!this.enabled || !message) return Promise.resolve(null);
    const options: CaptureOptions = typeof levelOrOptions === "string" ? { level: levelOrOptions } : levelOrOptions;
    const event = this.baseEvent(options.level ?? "info", options);
    event.message = message;
    return this.send(event, message);
  }

  /** Waits for the events being sent, at most `timeoutMs`. Resolves true when all finished. */
  async flush(timeoutMs = 2000): Promise<boolean> {
    if (this.pending.size === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      (timer as { unref?: () => void }).unref?.();
    });
    const done = Promise.allSettled([...this.pending]).then(() => true);
    const result = await Promise.race([done, timeout]);
    if (timer) clearTimeout(timer);
    return result;
  }

  // --- internals -----------------------------------------------------------------

  private baseEvent(level: ErrorLevel, options: CaptureOptions): ErrorReport {
    const event: ErrorReport = {
      event_id: newEventId(),
      timestamp: new Date().toISOString(),
      level,
      platform: this.config.platform,
      environment: this.config.environment,
    };
    if (this.config.release) event.release = this.config.release;
    if (this.config.dist) event.dist = this.config.dist;
    if (this.config.sdk) event.sdk = this.config.sdk;
    if (this.config.serverName) event.server_name = this.config.serverName;
    const transaction = options.transaction ?? safe(() => this.config.transaction?.(), undefined, this.logger);
    if (transaction) event.transaction = transaction;
    const contexts = { ...safe(() => this.config.contexts?.() ?? {}, {}, this.logger), ...this.contexts, ...(options.contexts ?? {}) };
    if (Object.keys(contexts).length > 0) event.contexts = contexts;
    const tags = { ...this.tags, ...(options.tags ?? {}) };
    if (Object.keys(tags).length > 0) event.tags = tags;
    const extra = { ...this.extra, ...(options.extra ?? {}) };
    if (Object.keys(extra).length > 0) event.extra = extra;
    const userId = safe(() => this.config.userId?.() ?? undefined, undefined, this.logger);
    const user: ErrorUser = { ...(userId ? { id: userId } : {}), ...(this.user ?? {}), ...(options.user ?? {}) };
    if (Object.keys(user).length > 0) event.user = user;
    if (this.sessionId) event.session_id = this.sessionId;
    if (options.fingerprint?.length) event.fingerprint = [...options.fingerprint];
    if (this.breadcrumbs.length > 0) event.breadcrumbs = this.breadcrumbs.map((b) => ({ ...b }));
    return event;
  }

  private async send(event: ErrorReport, original: unknown): Promise<string | null> {
    const title = eventTitle(event);
    if (this.ignored(title)) return null;
    const rate = this.config.sampleRate ?? 1;
    if (rate < 1 && Math.random() >= rate) return null;
    const signature = `${event.level}|${title}|${topFrame(event)}`;
    const now = Date.now();
    if (this.lastSignature && this.lastSignature.signature === signature && now - this.lastSignature.at < DUPLICATE_WINDOW_MS) {
      this.logger?.debug("[iforevents] duplicate error dropped", title);
      return null;
    }
    if (now < this.blockedUntil) return null;
    this.sentWindow = this.sentWindow.filter((t) => now - t < 60_000);
    if (this.sentWindow.length >= (this.config.maxEventsPerMinute ?? 30)) {
      this.logger?.warn("[iforevents] error budget for this minute spent; dropped", title);
      return null;
    }
    let final: ErrorReport | null = event;
    if (this.config.beforeSend) {
      try {
        final = await this.config.beforeSend(event, { originalException: original });
      } catch (error) {
        this.logger?.warn("[iforevents] beforeSend failed; event sent unchanged", error);
        final = event;
      }
    }
    if (!final) return null;
    this.lastSignature = { signature, at: now };
    this.sentWindow.push(now);
    // A crash may be the last thing this page or process does: let it outlive it.
    const keepalive = final.level === "fatal" || isUnloading();
    const ok = await this.track(this.post("/v1/events/error", final, keepalive, final.user?.id));
    return ok ? final.event_id : null;
  }

  private ignored(title: string): boolean {
    for (const pattern of this.config.ignoreErrors ?? []) {
      if (typeof pattern === "string" ? title.includes(pattern) : pattern.test(title)) return true;
    }
    return false;
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise);
    void promise.finally(() => this.pending.delete(promise)).catch(() => undefined);
    return promise;
  }

  /** POSTs JSON, with two retries for network and server errors. Never throws. */
  private async post(path: string, body: unknown, keepalive: boolean, user?: string): Promise<boolean> {
    const headers: Record<string, string> = { "Content-Type": "application/json", "X-Project-Key": this.config.projectKey };
    const userId = user || safe(() => this.config.userId?.() ?? undefined, undefined, this.logger);
    if (userId) headers["X-User-Id"] = userId;
    if (this.config.userAgent) headers["User-Agent"] = this.config.userAgent;
    const payload = JSON.stringify(body, jsonSafe());
    const url = this.config.baseUrl + path;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), this.config.timeout ?? 10_000) : null;
        (timer as { unref?: () => void } | null)?.unref?.();
        let res: Response;
        try {
          res = await this.fetchImpl(url, {
            method: "POST",
            headers,
            body: payload,
            keepalive: keepalive && payload.length < KEEPALIVE_LIMIT,
            signal: controller?.signal ?? null,
            ...(typeof window !== "undefined" ? { credentials: "omit" as const } : {}),
          });
        } finally {
          if (timer) clearTimeout(timer);
        }
        if (res.ok) return true;
        if (res.status === 429) {
          this.blockedUntil = Date.now() + retryAfterMs(res, await res.text().catch(() => ""));
          this.logger?.warn("[iforevents] error api rate limited until", new Date(this.blockedUntil).toISOString());
          return false;
        }
        if (res.status < 500) {
          this.logger?.warn(`[iforevents] error api refused ${path}`, res.status, await res.text().catch(() => ""));
          return false;
        }
      } catch (error) {
        this.logger?.debug(`[iforevents] ${path} failed`, error);
      }
      if (attempt < 2) await sleep(500 * (attempt + 1));
    }
    return false;
  }
}

/** The exceptions of an error and its causes, oldest cause first. */
export function exceptionsFrom(error: unknown, mechanism: { type: string; handled: boolean }): ExceptionValue[] {
  const chain: ExceptionValue[] = [];
  let current: unknown = error;
  const visited = new Set<unknown>();
  while (current !== undefined && current !== null && chain.length <= MAX_CAUSES && !visited.has(current)) {
    visited.add(current);
    chain.push(exceptionFrom(current, chain.length === 0 ? mechanism : { type: "chained", handled: mechanism.handled }));
    current = current instanceof Error || isErrorLike(current) ? (current as { cause?: unknown }).cause : undefined;
  }
  return chain.reverse();
}

function exceptionFrom(value: unknown, mechanism: { type: string; handled: boolean }): ExceptionValue {
  if (value instanceof Error || isErrorLike(value)) {
    const err = value as Error;
    const type = err.name && err.name !== "Error" ? err.name : (constructorName(err) ?? "Error");
    const out: ExceptionValue = { type, value: String(err.message ?? ""), mechanism };
    const frames = parseStack(err.stack);
    if (frames.length > 0) out.stacktrace = { frames };
    return out;
  }
  if (typeof value === "string") return { type: "Error", value, mechanism: { ...mechanism, data: { synthetic: true } } };
  if (typeof Event !== "undefined" && value instanceof Event) {
    return { type: "Event", value: `Event \`${value.type}\` captured as exception`, mechanism: { ...mechanism, data: { synthetic: true } } };
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort().slice(0, 10).join(", ");
    return { type: "Error", value: `Object captured as exception with keys: ${keys || "(none)"}`, mechanism: { ...mechanism, data: { synthetic: true } } };
  }
  return { type: "Error", value: `Non-error value captured as exception: ${String(value)}`, mechanism: { ...mechanism, data: { synthetic: true } } };
}

function isErrorLike(value: unknown): boolean {
  return value !== null && typeof value === "object" && typeof (value as { message?: unknown }).message === "string" && typeof (value as { stack?: unknown }).stack === "string";
}

function constructorName(err: object): string | undefined {
  const name = (err as { constructor?: { name?: string } }).constructor?.name;
  return name && name !== "Object" ? name : undefined;
}

function eventTitle(event: ErrorReport): string {
  const ex = event.exception?.[event.exception.length - 1];
  if (ex) return ex.value ? `${ex.type}: ${ex.value}` : ex.type;
  return event.message ?? "";
}

function topFrame(event: ErrorReport): string {
  const frames = event.exception?.[event.exception.length - 1]?.stacktrace?.frames;
  const f = frames?.[frames.length - 1];
  return f ? `${f.abs_path ?? ""}:${f.lineno ?? ""}:${f.colno ?? ""}` : "";
}

function retryAfterMs(res: Response, text: string): number {
  const header = Number(res.headers.get("retry-after"));
  if (Number.isFinite(header) && header > 0) return header * 1000;
  try {
    const body = JSON.parse(text) as { details?: { retry_after_seconds?: number }; retry_after_seconds?: number };
    const seconds = body.details?.retry_after_seconds ?? body.retry_after_seconds;
    if (typeof seconds === "number" && seconds > 0) return seconds * 1000;
  } catch {
    /* not json */
  }
  return 60_000;
}

function isUnloading(): boolean {
  const d = (globalThis as { document?: { visibilityState?: string } }).document;
  return d?.visibilityState === "hidden";
}

/** A replacer that keeps the payload serializable: no cycles, no functions, bounded strings. */
function jsonSafe(): (key: string, value: unknown) => unknown {
  const seen = new WeakSet<object>();
  return (_key, value) => {
    if (typeof value === "bigint") return value.toString();
    if (typeof value === "function" || typeof value === "symbol") return undefined;
    if (typeof value === "string" && value.length > 16_384) return value.slice(0, 16_384) + "…";
    if (value !== null && typeof value === "object") {
      if (seen.has(value)) return "[Circular]";
      seen.add(value);
    }
    return value;
  };
}

function safe<T>(fn: () => T, fallback: T, logger: Logger | null): T {
  try {
    return fn();
  } catch (error) {
    logger?.warn("[iforevents] error tracker callback failed", error);
    return fallback;
  }
}

/** A UUID v4. */
export function newEventId(): string {
  const bytes = new Uint8Array(16);
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    (t as { unref?: () => void }).unref?.();
  });
}
