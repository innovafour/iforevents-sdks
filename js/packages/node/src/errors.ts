import { arch, hostname, platform, release } from "node:os";
import { ErrorTracker, newEventId, type ErrorTrackerConfig, type ErrorUser } from "@iforevents/core";

export interface NodeErrorOptions extends Omit<ErrorTrackerConfig, "projectKey" | "baseUrl" | "platform" | "fetch" | "userAgent" | "contexts" | "sdk"> {
  /** Capture `uncaughtException` as a fatal error. Default true. */
  uncaughtException?: boolean;
  /**
   * Unhandled promise rejections. `strict` (default) does what Node does
   * without a handler: the process crashes, after the error is sent.
   * `warn` sends it as an error and keeps running. `none` ignores them.
   */
  unhandledRejection?: "strict" | "warn" | "none";
  /**
   * Exit with code 1 after an uncaught exception has been sent, as Node
   * does, when no other `uncaughtException` listener is installed.
   * Default true.
   */
  exitOnFatal?: boolean;
}

/** The contexts of a server error: os, runtime, device and app. */
export function nodeErrorContexts(): Record<string, Record<string, unknown>> {
  const contexts: Record<string, Record<string, unknown>> = {
    os: { name: platform(), version: release() },
    runtime: { name: "node", version: process.versions.node },
    device: { type: "server", arch: arch() },
  };
  const name = process.env.npm_package_name;
  const version = process.env.npm_package_version;
  if (name || version) contexts.app = { ...(name ? { name } : {}), ...(version ? { version } : {}) };
  return contexts;
}

/**
 * Creates an `ErrorTracker` for a server process, records the process
 * start as a session and installs the process handlers.
 */
export function createNodeErrorTracker(
  projectKey: string,
  options: NodeErrorOptions & { baseUrl?: string; fetch?: typeof fetch; sdk: { name: string; version: string }; userAgent?: string; startSession?: boolean },
): { tracker: ErrorTracker; uninstall: () => void } {
  const { uncaughtException = true, unhandledRejection = "strict", exitOnFatal = true, sdk, startSession = true, ...config } = options;
  const tracker = new ErrorTracker({
    ...config,
    projectKey,
    platform: "node",
    release: config.release ?? process.env.IFOREVENTS_RELEASE ?? process.env.npm_package_version,
    environment: config.environment ?? process.env.IFOREVENTS_ENVIRONMENT ?? process.env.NODE_ENV,
    serverName: config.serverName ?? hostname(),
    sdk,
    contexts: () => nodeErrorContexts(),
  });
  tracker.useSession(newEventId());
  if (startSession) void tracker.startSession();
  const uninstall = installNodeHandlers(tracker, { uncaughtException, unhandledRejection, exitOnFatal });
  return { tracker, uninstall };
}

/** Installs `uncaughtException` and `unhandledRejection` handlers; returns a function that removes them. */
export function installNodeHandlers(
  tracker: ErrorTracker,
  options: { uncaughtException?: boolean; unhandledRejection?: "strict" | "warn" | "none"; exitOnFatal?: boolean; exit?: (code: number) => void } = {},
): () => void {
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const undo: Array<() => void> = [];
  // Only the handler that sees the crash first decides to exit.
  let exiting = false;
  const crash = async (error: unknown, mechanism: string, listener: (...args: never[]) => void, event: "uncaughtException" | "unhandledRejection"): Promise<void> => {
    await tracker.captureException(error, { level: "fatal", handled: false, mechanism });
    await tracker.flush(2000);
    const others = event === "uncaughtException" ? process.listeners("uncaughtException") : process.listeners("unhandledRejection");
    const othersListen = (others as unknown[]).some((l) => l !== listener);
    if (options.exitOnFatal !== false && !othersListen && !exiting) {
      exiting = true;
      // What Node prints for a crash without handlers.
      process.stderr.write(`${error instanceof Error ? (error.stack ?? String(error)) : `Uncaught ${String(error)}`}\n`);
      exit(1);
    }
  };
  if (options.uncaughtException !== false) {
    const onUncaught = (error: Error): void => {
      void crash(error, "onuncaughtexception", onUncaught, "uncaughtException");
    };
    process.on("uncaughtException", onUncaught);
    undo.push(() => process.off("uncaughtException", onUncaught));
  }
  const mode = options.unhandledRejection ?? "strict";
  if (mode !== "none") {
    const onRejection = (reason: unknown): void => {
      if (mode === "warn") {
        void tracker.captureException(reason, { level: "error", handled: false, mechanism: "onunhandledrejection" });
        return;
      }
      void crash(reason, "onunhandledrejection", onRejection, "unhandledRejection");
    };
    process.on("unhandledRejection", onRejection);
    undo.push(() => process.off("unhandledRejection", onRejection));
  }
  return () => {
    for (const fn of undo.reverse()) fn();
  };
}

interface ExpressRequest {
  method?: string;
  originalUrl?: string;
  url?: string;
  path?: string;
  baseUrl?: string;
  route?: { path?: string };
  headers?: Record<string, string | string[] | undefined>;
  user?: { id?: unknown; email?: unknown; username?: unknown };
}

export interface ExpressHandlerOptions {
  /** Which errors to send; default those with a status of 500 or more (or none). */
  shouldCapture?: (error: unknown, status: number | undefined) => boolean;
  /** The user of the request; `req.user` (Passport and most auth middleware) by default. */
  user?: (req: ExpressRequest) => ErrorUser | undefined;
}

/**
 * Express (and Connect-style) error middleware: sends the error with the
 * route, method and path, then passes it on to your next error handler.
 * Install it after your routes and before your own error handlers.
 *
 *   app.use(expressErrorHandler(client.errors!));
 */
export function expressErrorHandler(tracker: ErrorTracker, options: ExpressHandlerOptions = {}): (error: unknown, req: ExpressRequest, res: { statusCode?: number }, next: (error?: unknown) => void) => void {
  return (error, req, res, next) => {
    const status = statusOf(error) ?? (res.statusCode && res.statusCode >= 400 ? res.statusCode : undefined);
    const capture = options.shouldCapture ? options.shouldCapture(error, status) : status === undefined || status >= 500;
    if (capture) {
      const route = req.route?.path ? `${req.baseUrl ?? ""}${req.route.path}` : (req.path ?? pathOf(req.originalUrl ?? req.url ?? ""));
      const user = options.user ? options.user(req) : userOf(req);
      void tracker.captureException(error, {
        handled: false,
        mechanism: "express",
        transaction: `${req.method ?? "GET"} ${route}`,
        contexts: { request: { method: req.method, url: pathOf(req.originalUrl ?? req.url ?? ""), ...(status ? { status_code: status } : {}) } },
        ...(user ? { user } : {}),
      });
    }
    next(error);
  };
}

function statusOf(error: unknown): number | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const e = error as { status?: unknown; statusCode?: unknown };
  const s = typeof e.status === "number" ? e.status : typeof e.statusCode === "number" ? e.statusCode : undefined;
  return s && s >= 100 && s < 600 ? s : undefined;
}

function userOf(req: ExpressRequest): ErrorUser | undefined {
  const u = req.user;
  if (!u || typeof u !== "object") return undefined;
  const user: ErrorUser = {};
  if (typeof u.id === "string" || typeof u.id === "number") user.id = String(u.id);
  if (typeof u.email === "string") user.email = u.email;
  if (typeof u.username === "string") user.username = u.username;
  return Object.keys(user).length > 0 ? user : undefined;
}

function pathOf(url: string): string {
  const i = url.search(/[?#]/);
  return i < 0 ? url : url.slice(0, i);
}
