import { describe, expect, it, vi } from "vitest";
import { ErrorBreadcrumbsIntegration, ErrorTracker, Iforevents, parseStack, type ErrorReport } from "../src/index";

const CHROME = `TypeError: Cannot read properties of undefined (reading 'ok')
    at pay (https://shop.example/assets/app.min.js:1:22)
    at async HTMLButtonElement.onClick (https://shop.example/assets/app.min.js:1:310)
    at Array.forEach (<anonymous>)
    at new Cart (webpack:///./src/cart.ts:10:5)
    at https://shop.example/assets/vendor.js:2:99
    at eval (eval at run (https://shop.example/assets/app.min.js:3:4), <anonymous>:1:1)`;

const FIREFOX = `pay@https://shop.example/assets/app.min.js:1:22
onClick/<@https://shop.example/assets/app.min.js:1:310
@https://shop.example/assets/vendor.js:2:99
`;

const NODE = `Error: boom
    at handler (/srv/app/src/routes.js:12:11)
    at Layer.handle [as handle_request] (/srv/app/node_modules/express/lib/router/layer.js:95:5)
    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)`;

describe("parseStack", () => {
  it("parses V8 traces oldest first", () => {
    const frames = parseStack(CHROME);
    expect(frames.map((f) => f.function)).toEqual(["eval", undefined, "new Cart", "Array.forEach", "HTMLButtonElement.onClick", "pay"]);
    const top = frames[frames.length - 1]!;
    expect(top).toEqual({ function: "pay", abs_path: "https://shop.example/assets/app.min.js", filename: "/assets/app.min.js", lineno: 1, colno: 22 });
    expect(frames[0]!.abs_path).toBe("https://shop.example/assets/app.min.js");
    expect(frames.find((f) => f.function === "Array.forEach")!.in_app).toBe(false);
  });
  it("parses SpiderMonkey and JavaScriptCore traces", () => {
    const frames = parseStack(FIREFOX);
    expect(frames.map((f) => [f.function, f.filename, f.lineno, f.colno])).toEqual([
      [undefined, "/assets/vendor.js", 2, 99],
      ["onClick", "/assets/app.min.js", 1, 310],
      ["pay", "/assets/app.min.js", 1, 22],
    ]);
  });
  it("marks node_modules and node internals as not in-app", () => {
    const frames = parseStack(NODE);
    expect(frames.map((f) => f.in_app)).toEqual([false, false, undefined]);
    expect(frames[2]).toMatchObject({ function: "handler", filename: "/srv/app/src/routes.js", lineno: 12 });
    expect(frames[1]!.function).toBe("Layer.handle [as handle_request]");
  });
  it("returns nothing for a missing stack", () => {
    expect(parseStack(undefined)).toEqual([]);
    expect(parseStack("just a message")).toEqual([]);
  });
});

function setup(config: Partial<ConstructorParameters<typeof ErrorTracker>[0]> = {}, status = 202) {
  const sent: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string>; keepalive?: boolean }> = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string>, keepalive: init.keepalive });
    return new Response(status === 429 ? JSON.stringify({ details: { retry_after_seconds: 30 } }) : "{}", { status });
  });
  const tracker = new ErrorTracker({ projectKey: "pk_test", baseUrl: "https://api.test/", fetch: fetchMock as unknown as typeof fetch, release: "shop@1.0.0", userId: () => "u-1", ...config });
  return { tracker, sent, fetchMock };
}

describe("ErrorTracker", () => {
  it("sends an exception with its causes, scope and breadcrumbs", async () => {
    const { tracker, sent } = setup({ contexts: () => ({ os: { name: "macOS" } }), sdk: { name: "test", version: "1" } });
    tracker.setTag("plan", "pro");
    tracker.setUser({ email: "a@b.c" });
    tracker.addBreadcrumb({ category: "ui.click", message: "button#pay" });
    await tracker.startSession("s-1");
    const cause = new RangeError("too big");
    const err = new Error("card declined", { cause });
    const id = await tracker.captureException(err, { tags: { step: "pay" } });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent.map((s) => s.url)).toEqual(["https://api.test/v1/events/error/session", "https://api.test/v1/events/error"]);
    expect(sent[0]!.body).toMatchObject({ session_id: "s-1", release: "shop@1.0.0", environment: "production", platform: "javascript" });
    const ev = sent[1]!.body as unknown as ErrorReport;
    expect(sent[1]!.headers["X-User-Id"]).toBe("u-1");
    expect(sent[1]!.headers["X-Project-Key"]).toBe("pk_test");
    expect(ev.exception!.map((e) => `${e.type}: ${e.value}`)).toEqual(["RangeError: too big", "Error: card declined"]);
    expect(ev.exception![1]!.mechanism).toEqual({ type: "generic", handled: true });
    expect(ev.exception![1]!.stacktrace!.frames.length).toBeGreaterThan(0);
    expect(ev).toMatchObject({ level: "error", release: "shop@1.0.0", session_id: "s-1", tags: { plan: "pro", step: "pay" }, user: { id: "u-1", email: "a@b.c" }, contexts: { os: { name: "macOS" } }, sdk: { name: "test", version: "1" } });
    expect(ev.breadcrumbs![0]).toMatchObject({ category: "ui.click", message: "button#pay" });
  });

  it("records a session start once per id", async () => {
    const { tracker, sent } = setup();
    await tracker.startSession("s-1");
    await tracker.startSession("s-1");
    expect(sent).toHaveLength(1);
  });

  it("sends messages and values that are not errors", async () => {
    const { tracker, sent } = setup();
    await tracker.captureMessage("cache warm", "warning");
    await tracker.captureException("plain string");
    await tracker.captureException({ code: 7, reason: "x" });
    expect(sent[0]!.body).toMatchObject({ message: "cache warm", level: "warning" });
    expect((sent[1]!.body as unknown as ErrorReport).exception![0]).toMatchObject({ type: "Error", value: "plain string" });
    expect((sent[2]!.body as unknown as ErrorReport).exception![0]!.value).toBe("Object captured as exception with keys: code, reason");
  });

  it("drops the same error object, consecutive duplicates, ignored and sampled errors", async () => {
    const { tracker, sent } = setup({ ignoreErrors: [/ResizeObserver/, "Script error"] });
    const err = new Error("once");
    await tracker.captureException(err);
    await tracker.captureException(err);
    const twice = () => new Error("loop");
    for (let i = 0; i < 3; i++) await tracker.captureException(twice());
    await tracker.captureException(new Error("ResizeObserver loop limit exceeded"));
    await tracker.captureMessage("Script error.", "error");
    expect(sent.map((s) => (s.body as unknown as ErrorReport).exception?.[0]?.value)).toEqual(["once", "loop"]);
    const sampled = setup({ sampleRate: 0 });
    await sampled.tracker.captureException(new Error("never"));
    expect(sampled.sent).toHaveLength(0);
  });

  it("keeps to the per-minute budget and backs off on 429", async () => {
    const { tracker, sent } = setup({ maxEventsPerMinute: 2 });
    for (let i = 0; i < 4; i++) await tracker.captureException(new Error(`e${i}`));
    expect(sent).toHaveLength(2);
    const limited = setup({}, 429);
    expect(await limited.tracker.captureException(new Error("a"))).toBeNull();
    await limited.tracker.captureException(new Error("b"));
    expect(limited.sent).toHaveLength(1);
  });

  it("lets beforeSend change or drop events and beforeBreadcrumb filter crumbs", async () => {
    const { tracker, sent } = setup({
      beforeSend: (ev) => (ev.exception?.[0]?.value === "secret" ? null : { ...ev, tags: { scrubbed: "yes" } }),
      beforeBreadcrumb: (b) => (b.category === "console" ? null : b),
      maxBreadcrumbs: 2,
    });
    tracker.addBreadcrumb({ category: "console", message: "noise" });
    for (const m of ["a", "b", "c"]) tracker.addBreadcrumb({ category: "ui.click", message: m });
    await tracker.captureException(new Error("secret"));
    await tracker.captureException(new Error("shown"));
    expect(sent).toHaveLength(1);
    const ev = sent[0]!.body as unknown as ErrorReport;
    expect(ev.tags).toEqual({ scrubbed: "yes" });
    expect(ev.breadcrumbs!.map((b) => b.message)).toEqual(["b", "c"]);
  });

  it("sends fatal errors with keepalive and survives cyclic extras", async () => {
    const { tracker, sent } = setup();
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    tracker.setExtra("state", cyclic);
    await tracker.captureException(new Error("crash"), { level: "fatal", handled: false, mechanism: "onerror" });
    expect(sent[0]!.keepalive).toBe(true);
    expect(sent[0]!.body).toMatchObject({ level: "fatal", extra: { state: { a: 1, self: "[Circular]" } } });
  });

  it("sends nothing while disabled", async () => {
    const { tracker, sent } = setup();
    tracker.setEnabled(false);
    await tracker.startSession("s");
    await tracker.captureException(new Error("x"));
    expect(sent).toHaveLength(0);
  });

  it("retries server errors and never throws", async () => {
    let calls = 0;
    const tracker = new ErrorTracker({
      projectKey: "pk",
      fetch: (async () => {
        calls++;
        if (calls < 3) throw new Error("offline");
        return new Response("{}", { status: 202 });
      }) as unknown as typeof fetch,
    });
    expect(await tracker.captureException(new Error("x"))).not.toBeNull();
    expect(calls).toBe(3);
  });

  it("turns analytics calls into breadcrumbs", async () => {
    const { tracker, sent } = setup();
    const ifo = new Iforevents({ integrations: [new ErrorBreadcrumbsIntegration(tracker)] });
    await ifo.init();
    await ifo.identify("user-9");
    await ifo.track("checkout_started", { cart: 3 });
    await ifo.page("checkout", {}, { previousRoute: "/cart", toRoute: "/checkout" });
    await tracker.captureException(new Error("x"));
    const crumbs = (sent[0]!.body as unknown as ErrorReport).breadcrumbs!;
    expect(crumbs.map((b) => [b.category, b.message])).toEqual([
      ["identify", "user-9"],
      ["track", "checkout_started"],
      ["navigation", "/cart → /checkout"],
    ]);
    expect(crumbs[1]!.data).toEqual({ properties: "cart" });
  });
});
