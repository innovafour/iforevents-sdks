export * from "@iforevents/core";
export { createBrowserIforevents, HeatmapRecorder, isHeatmapPreview, selectorOf, HEATMAP_PREVIEW_NAME, type BrowserIforevents, type BrowserIforeventsOptions, type QueuedCall, type HeatmapOptions, type HeatmapPayload, type HeatmapItem } from "./browser";
export { browserContext, browserEventContext, parseUserAgent, SDK_NAME, SDK_VERSION } from "./context";
export { IforeventsStatic as Iforevents } from "./static";
export { browserErrorContexts, browserVersion, createBrowserErrorTracker, installBrowserHandlers, stripQuery, type BrowserBreadcrumbOptions, type BrowserErrorOptions } from "./errors";
