const test = require("node:test");
const assert = require("node:assert/strict");
const { createClient } = require("../sdk");

const recorder = (ok = true) => {
    const requests = [];
    const fetch = async (url, init) => {
        requests.push({ url, init, body: JSON.parse(init.body) });
        return { ok };
    };
    return { requests, fetch };
};

const make = (t, extra = {}) => {
    const r = recorder(extra.ok);
    const client = createClient({ apiKey: "dp_live_x", endpoint: "https://dp.example.com/", fetch: r.fetch, flushIntervalMs: 3600000, ...extra });
    t.after(() => client.close());
    return { client, ...r };
};

test("refuses to start without a key or a valid endpoint", () => {
    assert.throws(() => createClient({ endpoint: "https://x.com" }), /apiKey/);
    assert.throws(() => createClient({ apiKey: "k", endpoint: "nope" }), /endpoint/);
});

test("flush posts metrics with the bearer key to /api/ingest", async (t) => {
    const { client, requests } = make(t);
    await client.flush();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://dp.example.com/api/ingest");
    assert.equal(requests[0].init.headers.Authorization, "Bearer dp_live_x");
    const metrics = requests[0].body.events[0];
    assert.equal(metrics.type, "metrics");
    assert.ok(metrics.memory.rssMb > 0);
    assert.equal(typeof metrics.eventLoopLagMs, "number");
});

test("middleware aggregates by route pattern and never sends URLs or headers", async (t) => {
    const { client, requests } = make(t);
    const middleware = client.expressMiddleware();
    const fire = (statusCode, path) => {
        const listeners = {};
        const res = { statusCode, once: (e, fn) => { listeners[e] = fn; } };
        const req = { method: "GET", baseUrl: "/api", route: { path } , originalUrl: "/api/users/42?token=secret", headers: { cookie: "s" } };
        middleware(req, res, () => {});
        listeners.finish();
    };
    fire(200, "/users/:id");
    fire(200, "/users/:id");
    fire(500, "/users/:id");
    await client.flush();
    const sent = JSON.stringify(requests[0].body);
    assert.equal(requests[0].body.events[0].requests.count, 3);
    assert.equal(requests[0].body.events[0].requests.errors, 1);
    assert.equal(requests[0].body.events[0].requests.slowestRoutes[0].route, "GET /api/users/:id");
    assert.equal(sent.includes("secret"), false);
    assert.equal(sent.includes("42"), false);
});

test("captured errors are sent once and beforeSend can edit or drop them", async (t) => {
    const { client, requests } = make(t, {
        beforeSend: (event) => event.message.includes("drop") ? null : { ...event, message: event.message.replace("secret", "***") }
    });
    client.captureException(new Error("leaked secret"));
    client.captureException(new Error("drop me"));
    await client.flush();
    const errors = requests[0].body.events.filter(e => e.type === "error");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].message, "leaked ***");
    await client.flush();
    assert.equal(requests[1].body.events.filter(e => e.type === "error").length, 0);
});

test("a failing server never throws and errors are retried", async (t) => {
    let up = false;
    const sent = [];
    const fetch = async (url, init) => { sent.push(JSON.parse(init.body)); if (!up) throw new Error("down"); return { ok: true }; };
    const client = createClient({ apiKey: "k", endpoint: "https://dp.example.com", fetch, flushIntervalMs: 3600000 });
    t.after(() => client.close());
    client.captureException(new Error("keep me"));
    await client.flush();
    up = true;
    await client.flush();
    const last = sent[sent.length - 1].events.filter(e => e.type === "error");
    assert.equal(last.length, 1);
    assert.equal(last[0].message, "keep me");
});

test("error handler records the error and passes it on", async (t) => {
    const { client, requests } = make(t);
    const boom = new Error("handler boom");
    let passed;
    client.expressErrorHandler()(boom, { method: "POST", route: { path: "/pay" }, baseUrl: "" }, {}, (e) => { passed = e; });
    assert.equal(passed, boom);
    await client.flush();
    const err = requests[0].body.events.find(e => e.type === "error");
    assert.equal(err.route, "POST /pay");
});
