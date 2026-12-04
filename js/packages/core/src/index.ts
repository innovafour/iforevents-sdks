export { Iforevents, type IforeventsOptions, type PageOptions } from "./iforevents";
export { Integration, safeExecute, type IntegrationHooks } from "./integration";
export { IForeventsAPIIntegration, anonymousId, messageId, type IForeventsAPIConfig, type QueuedEvent, type QueueStatus } from "./api-integration";
export { IForeventsAPIError, IForeventsAuthError, IForeventsQuotaExceededError, IForeventsRateLimitedError, classifyResponse } from "./errors";
export { MemoryStorage, WebStorage, type Storage } from "./storage";
export { flatten, isPlainObject } from "./flatten";
export { campaignFromSearch, defaultContext, defaultEventContext, detectRuntime, SDK_NAME, SDK_VERSION } from "./context";
export type { Properties, EventType, IdentifyEvent, TrackEvent, PageEvent, IntegrationResult, Logger, ContextProvider, EventContext, EventContextProvider } from "./types";
export {
  ATTRIBUTION_SESSION_MS,
  CLICK_ID_KEYS,
  UTM_KEYS,
  attributionFromQuery,
  attributionFromURL,
  hasAttribution,
  nextAttribution,
  parseAttributionState,
  withAttribution,
  type AttributionState,
} from "./attribution";
export {
  ErrorTracker,
  exceptionsFrom,
  newEventId,
  type Breadcrumb,
  type CaptureOptions,
  type ErrorReport,
  type ErrorLevel,
  type ErrorTrackerConfig,
  type ErrorUser,
  type ExceptionValue,
} from "./crash/tracker";
export { parseStack, filenameOf, isInApp, MAX_FRAMES, type StackFrame } from "./crash/stacktrace";
export { ErrorBreadcrumbsIntegration } from "./crash/breadcrumbs";
