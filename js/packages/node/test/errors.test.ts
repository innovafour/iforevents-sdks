import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MockApi, sleep } from "../../core/test/mock-server";
import { ErrorTracker, createIforevents, expressErrorHandler, installNodeHandlers, type ErrorReport } from "../src/index";

const api = new MockApi();
beforeAll(() => api.start());
afterAll(() => api.stop());
beforeEach(() => api.reset());

const errors = (): ErrorReport[] => api.byPath("/v1/events/error").map((r) => r.body as unknown as ErrorReport);

/** Runs `fn` with only the handlers it installs on the process (vitest has its own). */
async function isolated(events: Array<"uncaughtException" | "unhandledRejection">, fn: () => Promise<void>): Promise<void> {
  const saved = events.map((e) => [e, process.listeners(e)] as const);
  for (const e of events) process.removeAllListeners(e);
  try {
    await fn();
  } finally {
    for (const [e, listeners] of saved) {
      process.removeAllListeners(e);
      for (const l of listeners) process.on(e, l as (...args: unknown[]) => void);
    }
  }
}

describe("@iforevents/node error tracking", () => {
  let cleanup: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanup) await fn();
    cleanup = [];
  });

  it("wires the tracker: session, release, server context and tracked events as breadcrumbs", async () => {
    const client = await createIforevents({ projectKey: "pk_test", baseUrl: api.baseUrl, batchSize: 1, flushOnExit: false, errors: { release: "billing@3.1.0", environment: "staging" } });
    cleanup.push(() => client.shutdown());
    await client.iforevents.track("invoice_sent");
    const id = await client.captureException(new Error("smtp down"), { user: { id: "customer-7" } });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const ev = errors()[0]!;
    expect(ev).toMatchObject({ platform: "node", release: "billing@3.1.0", environment: "staging", sdk: { name: "@iforevents/node" }, user: { id: "customer-7" } });
    expect(ev.server_name).toBeTruthy();
    expect(ev.contexts!.runtime).toEqual({ name: "node", version: process.versions.node });
    expect(ev.breadcrumbs!.map((b) => b.message)).toContain("invoice_sent");
    expect(api.byPath("/v1/events/error")[0]!.headers["x-user-id"]).toBe("customer-7");
    expect(api.byPath("/v1/events/error/session")[0]!.body).toMatchObject({ release: "billing@3.1.0", platform: "node", session_id: ev.session_id });
    expect(String(api.byPath("/v1/events/error")[0]!.headers["user-agent"])).toMatch(/^iforevents-node\//);
  });

  it("is off unless asked for", async () => {
    const client = await createIforevents({ projectKey: "pk_test", baseUrl: api.baseUrl, flushOnExit: false });
    cleanup.push(() => client.shutdown());
    expect(client.errors).toBeNull();
    expect(await client.captureException(new Error("x"))).toBeNull();
  });

  it("sends an uncaught exception as fatal and exits like Node when it is the only handler", async () => {
    await isolated(["uncaughtException", "unhandledRejection"], async () => {
      const tracker = new ErrorTracker({ projectKey: "pk_test", baseUrl: api.baseUrl, platform: "node" });
      const exits: number[] = [];
      const write = process.stderr.write;
      process.stderr.write = (() => true) as typeof process.stderr.write;
      const uninstall = installNodeHandlers(tracker, { exit: (code) => exits.push(code) });
      try {
        process.emit("uncaughtException", new RangeError("boom"));
        process.emit("unhandledRejection", "no reason", Promise.resolve());
        for (let i = 0; i < 100 && exits.length === 0; i++) await sleep(20);
        await sleep(50);
      } finally {
        uninstall();
        process.stderr.write = write;
      }
      expect(exits).toEqual([1]);
      expect(errors().map((e) => [e.level, e.exception![0]!.type, e.exception![0]!.mechanism])).toEqual(
        expect.arrayContaining([
          ["fatal", "RangeError", { type: "onuncaughtexception", handled: false }],
          ["fatal", "Error", { type: "onunhandledrejection", handled: false, data: { synthetic: true } }],
        ]),
      );
      expect(process.listenerCount("uncaughtException")).toBe(0);
    });
  });

  it("keeps running when another handler listens, or rejections are set to warn", async () => {
    await isolated(["uncaughtException", "unhandledRejection"], async () => {
      const tracker = new ErrorTracker({ projectKey: "pk_test", baseUrl: api.baseUrl, platform: "node" });
      const exits: number[] = [];
      const mine = (): void => undefined;
      process.on("uncaughtException", mine);
      const uninstall = installNodeHandlers(tracker, { unhandledRejection: "warn", exit: (code) => exits.push(code) });
      try {
        process.emit("uncaughtException", new Error("handled elsewhere"));
        process.emit("unhandledRejection", new Error("rejected"), Promise.resolve());
        for (let i = 0; i < 100 && errors().length < 2; i++) await sleep(20);
        await sleep(50);
      } finally {
        uninstall();
        process.off("uncaughtException", mine);
      }
      expect(exits).toEqual([]);
      expect(errors().map((e) => `${e.level} ${e.exception![0]!.value}`).sort()).toEqual(["error rejected", "fatal handled elsewhere"]);
    });
  });

  it("captures server errors from Express with the route and passes them on", async () => {
    const tracker = new ErrorTracker({ projectKey: "pk_test", baseUrl: api.baseUrl, platform: "node", userId: () => "anon_server" });
    const handler = expressErrorHandler(tracker);
    const passed: unknown[] = [];
    const notFound = Object.assign(new Error("no invoice"), { status: 404 });
    handler(notFound, { method: "GET", originalUrl: "/invoices/9" }, {}, (e) => passed.push(e));
    const failure = new Error("db timeout");
    handler(failure, { method: "POST", baseUrl: "/api", route: { path: "/invoices/:id" }, originalUrl: "/api/invoices/9?token=x", user: { id: 12, email: "ops@shop.example" } }, { statusCode: 500 }, (e) => passed.push(e));
    await tracker.flush();
    expect(passed).toEqual([notFound, failure]);
    expect(errors()).toHaveLength(1);
    expect(errors()[0]).toMatchObject({
      transaction: "POST /api/invoices/:id",
      user: { id: "12", email: "ops@shop.example" },
      contexts: { request: { method: "POST", url: "/api/invoices/9", status_code: 500 } },
      exception: [{ value: "db timeout", mechanism: { type: "express", handled: false } }],
    });
  });

  const dist = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  it.skipIf(!existsSync(dist))("a real process that crashes sends the fatal error before it exits with code 1", async () => {
    const script = `
      import { createIforevents } from ${JSON.stringify(dist)};
      await createIforevents({ projectKey: "pk_test", baseUrl: ${JSON.stringify(api.baseUrl)}, errors: { release: "worker@1.0.0" } });
      setTimeout(() => { throw new TypeError("job.payload is undefined"); }, 10);
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    expect(code).toBe(1);
    expect(stderr).toContain("TypeError: job.payload is undefined");
    expect(errors()).toHaveLength(1);
    expect(errors()[0]).toMatchObject({ level: "fatal", release: "worker@1.0.0", exception: [{ type: "TypeError", mechanism: { type: "onuncaughtexception", handled: false } }] });
    expect(api.byPath("/v1/events/error/session")).toHaveLength(1);
  });
});
