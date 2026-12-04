import { arch, hostname, platform, release, type as osType } from "node:os";
import { ErrorBreadcrumbsIntegration, IForeventsAPIIntegration, Iforevents, type CaptureOptions, type ErrorLevel, type ErrorTracker, type EventContext, type IForeventsAPIConfig, type IforeventsOptions, type Integration, type Properties } from "@iforevents/core";

import { createNodeErrorTracker, type NodeErrorOptions } from "./errors";

export * from "@iforevents/core";
export { createNodeErrorTracker, expressErrorHandler, installNodeHandlers, nodeErrorContexts, type ExpressHandlerOptions, type NodeErrorOptions } from "./errors";

export const SDK_NAME = "@iforevents/node";
export const SDK_VERSION = "0.2.0";

/** Server context merged into identify traits, with the Flutter key names. */
export function nodeContext(extra: Properties = {}): Properties {
  return {
    sdk_name: SDK_NAME,
    sdk_version: SDK_VERSION,
    runtime: `node/${process.versions.node}`,
    device_platform: "server",
    device_brand: osType(),
    device_model: arch(),
    device_os_version: release(),
    device_app_version: process.env.npm_package_version ?? "",
    hostname: hostname(),
    os: platform(),
    ...extra,
  };
}

/** The request context of schema 2 (sdks/CONTRACT.md section 3.1): library, OS, device type, locale, time zone and the app npm runs. */
export function nodeEventContext(): EventContext {
  const context: EventContext = { library: { name: SDK_NAME, version: SDK_VERSION }, os: { name: platform(), version: release() }, device: { type: "server" } };
  try {
    const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
    if (locale) context.locale = locale;
    if (timeZone) context.timezone = timeZone;
  } catch {
    /* Intl without time zone data */
  }
  const name = process.env.npm_package_name;
  const version = process.env.npm_package_version;
  if (name || version) context.app = { ...(name ? { name } : {}), ...(version ? { version } : {}) };
  return context;
}

export interface NodeIforeventsOptions extends Omit<IForeventsAPIConfig, "userAgent" | "storage"> {
  /** Extra integrations besides the IForevents API. */
  integrations?: Integration[];
  /** Extra context merged into identify traits (app name, version, region). */
  context?: Properties;
  /** Flush on `beforeExit`. Default true. */
  flushOnExit?: boolean;
  /** Skip the IForevents API integration (only third-party adapters). Default false. */
  disableApi?: boolean;
  /**
   * Error tracking: uncaught exceptions and unhandled rejections (sent
   * before the process exits), breadcrumbs of tracked events, and a session
   * per process start, sent to /v1/events/error. Default false; `true`
   * turns it on, an object tunes it (release, environment, beforeSend).
   */
  errors?: boolean | NodeErrorOptions;
  onResult?: IforeventsOptions["onResult"];
}

/** Facade plus its api integration, ready to use. */
export interface NodeIforevents {
  iforevents: Iforevents;
  api: IForeventsAPIIntegration | null;
  /** The error tracker, or null when error tracking is off. */
  errors: ErrorTracker | null;
  /** Sends an error you caught. Resolves with the event id, or null when error tracking is off or the error was dropped. */
  captureException(error: unknown, options?: CaptureOptions): Promise<string | null>;
  /** Sends a message (`info` by default) as an error event. */
  captureMessage(message: string, level?: ErrorLevel | CaptureOptions): Promise<string | null>;
  /** Flushes every integration and stops timers. Call before the process exits. */
  shutdown(): Promise<void>;
}

/**
 * Creates and initializes an `Iforevents` for a server process. Batching is
 * on by default (10 events / 5 s); `flushOnExit` drains the queue on
 * `process.beforeExit`. Call `shutdown()` from your own SIGTERM handler.
 */
export async function createIforevents(options: NodeIforeventsOptions): Promise<NodeIforevents> {
  const { integrations = [], context = {}, flushOnExit = true, disableApi = false, errors = false, onResult, ...apiConfig } = options;
  const api = disableApi
    ? null
    : new IForeventsAPIIntegration({
        eventContext: nodeEventContext,
        ...apiConfig,
        userAgent: `iforevents-node/${SDK_VERSION} node/${process.versions.node} (${platform()}; ${arch()})`,
      });
  const errorTracking =
    errors !== false
      ? createNodeErrorTracker(apiConfig.projectKey, {
          debug: apiConfig.debug,
          logger: apiConfig.logger,
          ...(errors === true ? {} : errors),
          baseUrl: apiConfig.baseUrl,
          fetch: apiConfig.fetch,
          userAgent: `iforevents-node/${SDK_VERSION} node/${process.versions.node} (${platform()}; ${arch()})`,
          sdk: { name: SDK_NAME, version: SDK_VERSION },
          userId: () => api?.currentUserId,
          startSession: false,
        })
      : null;
  const tracker = errorTracking?.tracker ?? null;
  const iforevents = new Iforevents({
    integrations: [...(api ? [api] : []), ...integrations, ...(tracker ? [new ErrorBreadcrumbsIntegration(tracker)] : [])],
    context: () => nodeContext(context),
    debug: apiConfig.debug,
    logger: apiConfig.logger,
    onResult,
  });
  await iforevents.init();
  // After init, so the session start carries the process's user id.
  if (tracker) void tracker.startSession();

  let stopped = false;
  const shutdown = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    errorTracking?.uninstall();
    await tracker?.flush();
    await iforevents.shutdown();
  };
  if (flushOnExit) {
    process.once("beforeExit", () => {
      void shutdown();
    });
  }
  return {
    iforevents,
    api,
    errors: tracker,
    captureException: async (error, captureOptions) => (tracker ? tracker.captureException(error, captureOptions) : null),
    captureMessage: async (message, level) => (tracker ? tracker.captureMessage(message, level) : null),
    shutdown,
  };
}
