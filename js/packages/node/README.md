# @iforevents/node

IForevents analytics for Node.js servers. Batches events, retries transient
failures, drains the queue on exit, and fans every call out to any
third-party adapter you add. Built on `@iforevents/core`.

> The SDK takes the **project key** only. It is a public write key. The
> project secret belongs to your server-side analytics reads, never here.

```bash
npm install @iforevents/node
```

```ts
import { createIforevents } from "@iforevents/node";

const { iforevents, shutdown } = await createIforevents({
  projectKey: process.env.IFOREVENTS_PROJECT_KEY!,
  // baseUrl: "https://your-self-hosted-api", batchSize: 50, flushInterval: 2000,
});

await iforevents.identify("user_123", { email: "ada@example.com", plan: "pro" });
await iforevents.track("invoice_paid", { amount: 120, currency: "USD" });

process.on("SIGTERM", () => shutdown().finally(() => process.exit(0)));
```

## Error tracking

```ts
import express from "express";
import { createIforevents, expressErrorHandler } from "@iforevents/node";

const client = await createIforevents({
  projectKey: process.env.IFOREVENTS_PROJECT_KEY!,
  errors: { release: "billing@3.1.0" }, // or IFOREVENTS_RELEASE, else npm_package_version
});

const app = express();
// ...routes...
app.use(expressErrorHandler(client.errors!)); // after the routes, before your error handlers

try {
  await sendInvoice();
} catch (error) {
  await client.captureException(error, { user: { id: customerId } });
}
```

With `errors` on, an uncaught exception or an unhandled rejection is sent
as a fatal error before the process exits with code 1, as Node does
without handlers (`unhandledRejection: "warn"` keeps the process running;
the process keeps running too when your own `uncaughtException` handler is
installed). Each process start is a session, so the dashboard shows
crash-free rates per release. Express errors with a status under 500 are
not sent. Tracked events become breadcrumbs. Upload the source maps of a
bundled server with [`@iforevents/cli`](../cli).

Adapters: `@iforevents/mixpanel`, `@iforevents/amplitude`, `@iforevents/segment`, `@iforevents/posthog`.

```ts
import { MixpanelIntegration } from "@iforevents/mixpanel/node";
const { iforevents } = await createIforevents({ projectKey, integrations: [new MixpanelIntegration({ token })] });
```

MIT
