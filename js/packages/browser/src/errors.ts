import { ErrorTracker, newEventId, type Breadcrumb, type ErrorTrackerConfig } from "@iforevents/core";
import { SDK_NAME, SDK_VERSION, parseUserAgent } from "./context";
import { selectorOf } from "./heatmap";

/** What the browser records before an error. Every kind is on by default. */
export interface BrowserBreadcrumbOptions {
  /** Clicks, as a CSS selector of the element. */
  clicks?: boolean;
  /** `console.log`, `info`, `warn` and `error` calls. */
  console?: boolean;
  /** History changes (single-page apps). */
  navigation?: boolean;
  /** `fetch` and `XMLHttpRequest`: method, url without query, status and time. */
  http?: boolean;
}

export interface BrowserErrorOptions extends Omit<ErrorTrackerConfig, "projectKey" | "baseUrl" | "platform" | "fetch" | "userAgent" | "contexts" | "transaction" | "sdk"> {
  /** Catch `window.onerror` and unhandled promise rejections. Default true. */
  globalHandlers?: boolean;
  /** Breadcrumbs to record; `false` records none. */
  breadcrumbs?: boolean | BrowserBreadcrumbOptions;
}

const SESSION_KEY = "iforevents.error_session";

/** Version of the browser from the user agent (`Chrome/131.0` -> `131.0`). */
export function browserVersion(ua: string): string {
  const m = ua.match(/(?:Edg|OPR|Firefox|Chrome)\/([\d.]+)/) ?? ua.match(/Version\/([\d.]+).*Safari/);
  return m?.[1] ?? "";
}

/** The contexts of a browser error: browser, os, device and the page. */
export function browserErrorContexts(appVersion = ""): Record<string, Record<string, unknown>> {
  const device: Record<string, unknown> = { type: "web" };
  const contexts: Record<string, Record<string, unknown>> = { device };
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent ?? "";
    const { browser, os, osVersion } = parseUserAgent(ua);
    contexts.browser = { name: browser, version: browserVersion(ua) };
    contexts.os = osVersion ? { name: os, version: osVersion } : { name: os };
    if (navigator.language) device.locale = navigator.language;
  }
  if (typeof window !== "undefined") {
    device.screen = `${window.screen?.width ?? 0}x${window.screen?.height ?? 0}`;
    contexts.page = { url: stripQuery(window.location.href) };
  }
  if (appVersion) contexts.app = { version: appVersion };
  return contexts;
}

/**
 * Creates an `ErrorTracker` for the page and installs the browser handlers:
 * `error` and `unhandledrejection`, breadcrumbs for clicks, console,
 * navigation, fetch and XHR, and a session per browser tab.
 */
export function createBrowserErrorTracker(
  projectKey: string,
  options: BrowserErrorOptions & { baseUrl?: string; appVersion?: string; userId?: () => string | null | undefined; fetch?: typeof fetch; startSession?: boolean },
): { tracker: ErrorTracker; uninstall: () => void; startSession: () => Promise<void> } {
  const { globalHandlers = true, breadcrumbs = true, appVersion = "", startSession = true, ...config } = options;
  const tracker = new ErrorTracker({
    ...config,
    projectKey,
    platform: "javascript",
    release: config.release ?? (appVersion || undefined),
    sdk: { name: SDK_NAME, version: SDK_VERSION },
    contexts: () => browserErrorContexts(appVersion),
    transaction: () => (typeof window !== "undefined" ? window.location.pathname : undefined),
  });
  const uninstall = typeof window === "undefined" ? () => undefined : installBrowserHandlers(tracker, { globalHandlers, breadcrumbs: breadcrumbs === true ? {} : breadcrumbs });
  // The session start needs the user id: callers that load it first start the session themselves.
  if (typeof window !== "undefined") tracker.useSession(tabSession());
  const begin = (): Promise<void> => (typeof window !== "undefined" ? tracker.startSession() : Promise.resolve());
  if (startSession) void begin();
  return { tracker, uninstall, startSession: begin };
}

/** The error session of this tab: one per browser tab, kept across reloads. */
function tabSession(): string {
  try {
    const existing = sessionStorage.getItem(SESSION_KEY);
    if (existing) return existing;
    const id = newEventId();
    sessionStorage.setItem(SESSION_KEY, id);
    return id;
  } catch {
    return newEventId();
  }
}

/** Installs the handlers on `window`; returns a function that removes them. */
export function installBrowserHandlers(tracker: ErrorTracker, options: { globalHandlers?: boolean; breadcrumbs?: false | BrowserBreadcrumbOptions } = {}): () => void {
  const undo: Array<() => void> = [];
  if (options.globalHandlers !== false) {
    const onError = (event: Event): void => {
      const e = event as ErrorEvent;
      if (e.error !== undefined && e.error !== null) {
        void tracker.captureException(e.error, { handled: false, mechanism: "onerror" });
        return;
      }
      // Cross-origin scripts report only "Script error." without the error.
      const where = e.filename ? `\n    at ${e.filename}:${e.lineno ?? 0}:${e.colno ?? 0}` : "";
      void tracker.captureException({ name: "Error", message: e.message || "Unknown error", stack: `Error: ${e.message}${where}` }, { handled: false, mechanism: "onerror" });
    };
    const onRejection = (event: Event): void => {
      const reason = (event as PromiseRejectionEvent).reason as unknown;
      if (reason !== null && (typeof reason === "object" || typeof reason === "function")) {
        void tracker.captureException(reason, { handled: false, mechanism: "onunhandledrejection" });
      } else {
        void tracker.captureException({ name: "UnhandledRejection", message: `Non-Error promise rejection captured with value: ${String(reason)}`, stack: "" }, { handled: false, mechanism: "onunhandledrejection" });
      }
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    undo.push(() => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    });
  }
  const crumbs = options.breadcrumbs;
  if (crumbs !== false) {
    const opts = crumbs ?? {};
    if (opts.clicks !== false) undo.push(clickBreadcrumbs(tracker));
    if (opts.console !== false) undo.push(consoleBreadcrumbs(tracker));
    if (opts.navigation !== false) undo.push(navigationBreadcrumbs(tracker));
    if (opts.http !== false) {
      undo.push(fetchBreadcrumbs(tracker));
      undo.push(xhrBreadcrumbs(tracker));
    }
  }
  return () => {
    for (const fn of undo.reverse()) fn();
  };
}

function clickBreadcrumbs(tracker: ErrorTracker): () => void {
  let last: { target: EventTarget | null; at: number } = { target: null, at: 0 };
  const onClick = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const now = Date.now();
    // A double click is one breadcrumb.
    if (last.target === target && now - last.at < 1000) return;
    last = { target, at: now };
    let message: string;
    try {
      message = selectorOf(target);
    } catch {
      message = target.tagName.toLowerCase();
    }
    tracker.addBreadcrumb({ type: "user", category: "ui.click", message });
  };
  document.addEventListener("click", onClick, true);
  return () => document.removeEventListener("click", onClick, true);
}

function consoleBreadcrumbs(tracker: ErrorTracker): () => void {
  const levels = { log: "info", info: "info", warn: "warning", error: "error" } as const;
  const originals: Partial<Record<keyof typeof levels, (...args: unknown[]) => void>> = {};
  for (const method of Object.keys(levels) as Array<keyof typeof levels>) {
    const original = console[method];
    if (typeof original !== "function") continue;
    originals[method] = original;
    console[method] = function (this: Console, ...args: unknown[]) {
      const first = args[0];
      // The SDK's own logs are not the app's story.
      if (!(typeof first === "string" && first.startsWith("[iforevents]"))) {
        tracker.addBreadcrumb({ type: "debug", category: "console", level: levels[method], message: args.map(stringify).join(" ") });
      }
      return original.apply(this, args);
    };
  }
  return () => {
    for (const [method, original] of Object.entries(originals)) (console as unknown as Record<string, unknown>)[method] = original;
  };
}

function navigationBreadcrumbs(tracker: ErrorTracker): () => void {
  let from = window.location.pathname + window.location.search;
  const record = (): void => {
    const to = window.location.pathname + window.location.search;
    if (to === from) return;
    tracker.addBreadcrumb({ type: "navigation", category: "navigation", message: `${stripQuery(from)} → ${stripQuery(to)}`, data: { from: stripQuery(from), to: stripQuery(to) } });
    from = to;
  };
  const history = window.history;
  const originals = { pushState: history.pushState, replaceState: history.replaceState };
  for (const method of ["pushState", "replaceState"] as const) {
    const original = originals[method];
    history[method] = function (this: History, ...args: Parameters<History["pushState"]>) {
      const result = original.apply(this, args);
      record();
      return result;
    } as History["pushState"];
  }
  window.addEventListener("popstate", record);
  return () => {
    // Only restore when nothing wrapped them after us.
    window.removeEventListener("popstate", record);
    history.pushState = originals.pushState;
    history.replaceState = originals.replaceState;
  };
}

function fetchBreadcrumbs(tracker: ErrorTracker): () => void {
  const original = window.fetch;
  if (typeof original !== "function") return () => undefined;
  const own = tracker.config.baseUrl;
  window.fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String((input as Request).url ?? "");
    const method = String(init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
    const started = Date.now();
    const promise = original.call(window, input, init);
    if (url.startsWith(own)) return promise;
    return promise.then(
      (res) => {
        tracker.addBreadcrumb(httpCrumb("fetch", method, url, res.status, Date.now() - started));
        return res;
      },
      (error: unknown) => {
        tracker.addBreadcrumb({ ...httpCrumb("fetch", method, url, 0, Date.now() - started), level: "error", data: { method, url: stripQuery(url), error: String(error) } });
        throw error;
      },
    );
  } as typeof fetch;
  return () => {
    window.fetch = original;
  };
}

function xhrBreadcrumbs(tracker: ErrorTracker): () => void {
  if (typeof XMLHttpRequest === "undefined") return () => undefined;
  const proto = XMLHttpRequest.prototype;
  const { open, send } = proto;
  const own = tracker.config.baseUrl;
  const info = new WeakMap<XMLHttpRequest, { method: string; url: string }>();
  proto.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    info.set(this, { method: String(method).toUpperCase(), url: String(url) });
    return (open as (...a: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof proto.open;
  proto.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const meta = info.get(this);
    if (meta && !meta.url.startsWith(own)) {
      const started = Date.now();
      this.addEventListener("loadend", () => tracker.addBreadcrumb(httpCrumb("xhr", meta.method, meta.url, this.status, Date.now() - started)));
    }
    return send.call(this, body);
  };
  return () => {
    proto.open = open;
    proto.send = send;
  };
}

function httpCrumb(category: string, method: string, url: string, status: number, ms: number): Breadcrumb {
  const level = status === 0 || status >= 500 ? "error" : status >= 400 ? "warning" : "info";
  return { type: "http", category, level, message: `${method} ${stripQuery(url)} [${status || "failed"}]`, data: { method, url: stripQuery(url), status_code: status, duration_ms: ms } };
}

/** A url without its query and fragment, which often carry tokens. */
export function stripQuery(url: string): string {
  const i = url.search(/[?#]/);
  return i < 0 ? url : url.slice(0, i);
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
