import { Integration } from "../integration";
import type { IdentifyEvent, PageEvent, TrackEvent } from "../types";
import type { ErrorTracker } from "./tracker";

/**
 * Turns analytics calls into breadcrumbs, so an error shows the events the
 * user fired before it: tracks as `track`, page views as `navigation`
 * (unless the platform records navigation itself) and identify as `user`.
 * Property values are not copied; only their names are.
 */
export class ErrorBreadcrumbsIntegration extends Integration {
  constructor(
    private readonly tracker: ErrorTracker,
    private readonly options: { pages?: boolean } = {},
  ) {
    super({}, "ErrorBreadcrumbsIntegration");
  }

  override async identify(event: IdentifyEvent): Promise<void> {
    this.tracker.addBreadcrumb({ type: "user", category: "identify", message: event.customId });
  }

  override async track(event: TrackEvent): Promise<void> {
    if (event.type === "page_view") return this.page({ name: event.name, properties: event.properties, timestamp: event.timestamp });
    this.tracker.addBreadcrumb({ type: "default", category: "track", message: event.name, data: keys(event.properties) });
  }

  override async page(event: PageEvent): Promise<void> {
    if (this.options.pages === false) return;
    const to = event.toRoute ?? (typeof event.properties.page === "string" ? event.properties.page : event.name);
    this.tracker.addBreadcrumb({ type: "navigation", category: "navigation", message: event.previousRoute ? `${event.previousRoute} → ${to}` : to });
  }

  override async reset(): Promise<void> {
    this.tracker.addBreadcrumb({ type: "user", category: "reset", message: "user reset" });
  }
}

function keys(properties: Record<string, unknown>): Record<string, unknown> | undefined {
  const names = Object.keys(properties);
  return names.length > 0 ? { properties: names.slice(0, 20).join(", ") } : undefined;
}
