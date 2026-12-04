import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MockApi, sleep } from "../../core/test/mock-server";
import { Iforevents, browserVersion, createBrowserIforevents, stripQuery, type ErrorReport } from "../src/index";

const api = new MockApi();
beforeAll(() => api.start());
afterAll(() => api.stop());
beforeEach(() => {
  api.reset();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(async () => {
  await Iforevents._resetForTests();
});

const errors = (): ErrorReport[] => api.byPath("/v1/events/error").map((r) => r.body as unknown as ErrorReport);

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await sleep(20);
}

describe("@iforevents/browser error tracking", () => {
  it("is off unless asked for", async () => {
    const client = Iforevents.init("pk_test", { baseUrl: api.baseUrl, batchSize: 1, heatmaps: false });
    expect(client.errors).toBeNull();
    expect(await Iforevents.captureException(new Error("x"))).toBeNull();
    window.dispatchEvent(new ErrorEvent("error", { message: "ignored" }));
    await sleep(50);
    expect(api.byPath("/v1/events/error")).toHaveLength(0);
    expect(api.byPath("/v1/events/error/session")).toHaveLength(0);
  });

  it("captures unhandled errors and rejections with breadcrumbs, the user and the session", async () => {
    history.replaceState({}, "", "/cart?token=secret");
    const client = Iforevents.init("pk_test", { baseUrl: api.baseUrl, batchSize: 1, heatmaps: false, appVersion: "2.1.0", errors: { release: "shop@2.1.0", environment: "staging" } });
    await client.identify("user-42");
    await client.track("checkout_started", { items: 2 });
    const button = document.createElement("button");
    button.id = "pay";
    document.body.appendChild(button);
    button.click();
    console.warn("low stock", { sku: "a1" });
    history.pushState({}, "", "/checkout");
    const other = api.baseUrl.replace("127.0.0.1", "localhost");
    await fetch(`${other}/api/pay?card=4242`, { method: "POST", body: "{}" }).catch(() => undefined);

    window.dispatchEvent(new ErrorEvent("error", { error: new TypeError("card.ok is not a function"), message: "card.ok is not a function" }));
    const rejection = Object.assign(new Event("unhandledrejection"), { reason: "timeout" });
    window.dispatchEvent(rejection);
    await until(() => errors().length === 2);

    const [crash, rejected] = errors();
    expect(crash!.exception![0]).toMatchObject({ type: "TypeError", value: "card.ok is not a function", mechanism: { type: "onerror", handled: false } });
    expect(crash).toMatchObject({ platform: "javascript", release: "shop@2.1.0", environment: "staging", transaction: "/checkout", sdk: { name: "@iforevents/browser" } });
    expect(crash!.contexts!.page).toEqual({ url: `${location.origin}/checkout` });
    expect(crash!.contexts!.device).toMatchObject({ type: "web" });
    expect(crash!.session_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(api.byPath("/v1/events/error/session")[0]!.body).toMatchObject({ session_id: crash!.session_id, release: "shop@2.1.0", platform: "javascript" });
    const errorRequest = api.byPath("/v1/events/error")[0]!;
    expect(errorRequest.headers["x-user-id"]).toBe("user-42");
    const crumbs = crash!.breadcrumbs!.map((b) => `${b.category}: ${b.message}`);
    expect(crumbs).toEqual(
      expect.arrayContaining(["identify: user-42", "track: checkout_started", "ui.click: button#pay", 'console: low stock {"sku":"a1"}', "navigation: /cart → /checkout"]),
    );
    expect(crumbs.find((c) => c.startsWith("fetch:"))).toMatch(/^fetch: POST http:\/\/localhost:\d+\/api\/pay \[\d+\]$/);
    // The SDK's own requests and query strings never show up.
    expect(crumbs.some((c) => c.includes("/v1/events"))).toBe(false);
    expect(crumbs.some((c) => c.includes("secret") || c.includes("4242"))).toBe(false);
    expect(rejected!.exception![0]).toMatchObject({ type: "UnhandledRejection", value: "Non-Error promise rejection captured with value: timeout", mechanism: { type: "onunhandledrejection", handled: false } });
  });

  it("keeps one session per tab and sends cross-origin script errors with their location", async () => {
    const client = Iforevents.init("pk_test", { baseUrl: api.baseUrl, batchSize: 1, heatmaps: false, errors: true });
    window.dispatchEvent(new ErrorEvent("error", { message: "Script error.", filename: "https://cdn.example/widget.js", lineno: 1, colno: 9 }));
    await until(() => errors().length === 1);
    const frames = errors()[0]!.exception![0]!.stacktrace!.frames;
    expect(frames[0]).toMatchObject({ abs_path: "https://cdn.example/widget.js", lineno: 1, colno: 9 });
    const id = client.errors!.currentSessionId;
    await Iforevents._resetForTests();
    const again = Iforevents.init("pk_test", { baseUrl: api.baseUrl, batchSize: 1, heatmaps: false, errors: true });
    expect(again.errors!.currentSessionId).toBe(id);
    await sleep(50);
    expect(api.byPath("/v1/events/error/session")).toHaveLength(2);
  });

  it("sends caught errors and messages, and restores the patched globals on shutdown", async () => {
    const originalFetch = window.fetch;
    const originalWarn = console.warn;
    const client = Iforevents.init("pk_test", { baseUrl: api.baseUrl, batchSize: 1, heatmaps: false, errors: { beforeSend: (ev) => ({ ...ev, tags: { ...ev.tags, team: "pay" } }) } });
    expect(window.fetch).not.toBe(originalFetch);
    const id = await Iforevents.captureException(new Error("handled"), { tags: { step: "1" } });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    await client.captureMessage("slow checkout", "warning");
    expect(errors().map((e) => [e.level, e.tags])).toEqual([
      ["error", { step: "1", team: "pay" }],
      ["warning", { team: "pay" }],
    ]);
    await client.shutdown();
    expect(window.fetch).toBe(originalFetch);
    expect(console.warn).toBe(originalWarn);
  });

  it("reads browser versions and strips queries", () => {
    expect(browserVersion("Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.86 Safari/537.36")).toBe("131.0.6778.86");
    expect(browserVersion("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1")).toBe("17.5");
    expect(stripQuery("https://a.b/c?d=1#e")).toBe("https://a.b/c");
  });
});
