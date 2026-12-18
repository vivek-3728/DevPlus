# devpulse-sdk

Sends memory, CPU, slow-route and error reports from a Node.js app (18 or newer) to your DevPulse server. No dependencies.

1. In DevPulse, open your site and, under "App health and errors", create a key.
2. Install and add three lines to your Express app:

```js
const devpulse = require("devpulse-sdk");
devpulse.init({ apiKey: process.env.DEVPULSE_KEY, endpoint: "https://your-devpulse.example.com" });

app.use(devpulse.expressMiddleware()); // before your routes
// ...routes...
app.use(devpulse.expressErrorHandler()); // after your routes
```

## What is sent

Every minute: memory, CPU, event loop lag, request count, error count, average and p95 time, and the five slowest route patterns (such as `GET /users/:id`). Errors: name, message and stack trace.

Never sent: URLs, query strings, headers, cookies or request bodies. Error messages can still contain data, so use `beforeSend` to clean them or return `null` to drop one:

```js
devpulse.init({ apiKey, endpoint, beforeSend: (event) => ({ ...event, message: event.message.replace(/\d{6,}/g, "***") }) });
```

## Options and functions

`init({ apiKey, endpoint, flushIntervalMs = 60000, beforeSend, enabled = true })`, `captureException(error)`, `flush()`, `close()`. Call `await devpulse.close()` during shutdown to send what is pending.

The SDK never throws into your app, gives up on a request after 5 seconds, keeps at most 50 unsent errors, and its timer does not keep the process alive. It does not hook `unhandledRejection`; report those yourself with `captureException`.
