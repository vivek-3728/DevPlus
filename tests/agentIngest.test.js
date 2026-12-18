const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const { sanitizeIngestBody, fingerprintOf } = require("../src/services/ingestSanitizer");
const agentService = require("../src/services/agentService");
const agentRepository = require("../src/repositories/agentRepository");
const projectService = require("../src/services/projectService");
const ingestRoutes = require("../src/routes/ingestRoutes");
const errorHandler = require("../src/middleware/errorHandler");

const NOW = Date.parse("2026-12-19T10:00:00Z");
const owner = { userId: 5, role: "user" };

const stub = (t, target, replacements) => {
    const originals = {};
    for (const [name, fn] of Object.entries(replacements)) {
        originals[name] = target[name];
        target[name] = fn;
    }
    t.after(() => Object.assign(target, originals));
};

test("sanitizer rejects bodies that are not { events: [] } and oversized batches", () => {
    for (const body of [null, [], "x", {}, { events: "no" }]) {
        assert.throws(() => sanitizeIngestBody(body, NOW), { statusCode: 400 });
    }
    assert.throws(() => sanitizeIngestBody({ events: new Array(101).fill({}) }, NOW), { statusCode: 400 });
});

test("sanitizer keeps valid events, bounds values and counts the rest as rejected", () => {
    const result = sanitizeIngestBody({
        events: [
            { type: "metrics", at: "2026-12-19T09:59:00Z", memory: { rssMb: 120.456, heapUsedMb: -5 },
              cpuPercent: "high", requests: { count: 10, slowestRoutes: new Array(9).fill({ route: "GET /a", count: 1, avgMs: 3 }) } },
            { type: "error", name: "TypeError", message: "x".repeat(5000), stack: "s".repeat(9000), route: "GET /u" },
            { type: "error" },
            { type: "weird" },
            "text"
        ]
    }, NOW);
    assert.equal(result.metrics.length, 1);
    assert.equal(result.metrics[0].values.memory.rssMb, 120.46);
    assert.equal(result.metrics[0].values.memory.heapUsedMb, null);
    assert.equal(result.metrics[0].values.cpuPercent, null);
    assert.equal(result.metrics[0].values.requests.slowestRoutes.length, 5);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].message.length, 1000);
    assert.equal(result.errors[0].stack.length, 4000);
    assert.equal(result.rejected, 3);
});

test("sanitizer replaces implausible timestamps with the receive time", () => {
    const { metrics } = sanitizeIngestBody({ events: [
        { type: "metrics", at: "2099-01-01T00:00:00Z" },
        { type: "metrics", at: "2001-01-01T00:00:00Z" },
        { type: "metrics", at: "nonsense" }
    ] }, NOW);
    for (const entry of metrics) assert.equal(entry.recordedAt.getTime(), NOW);
});

test("fingerprints ignore numbers and line positions but not the error itself", () => {
    const stackA = "Error\n    at run (/app/a.js:10:5)";
    const stackB = "Error\n    at run (/app/a.js:99:1)";
    assert.equal(fingerprintOf("Error", "user 41 missing", stackA), fingerprintOf("Error", "user 7 missing", stackB));
    assert.notEqual(fingerprintOf("Error", "user 41 missing", stackA), fingerprintOf("Error", "db down", stackA));
});

test("createKey stores only a hash and shows the key once", async (t) => {
    let saved;
    stub(t, projectService, { getProjectById: async () => ({ id: 7, owner_id: 5 }) });
    stub(t, agentRepository, {
        countActiveKeys: async () => 0,
        createKey: async (projectId, data) => {
            saved = data;
            return { id: "3", name: data.name, key_prefix: data.keyPrefix, created_at: "c", last_used_at: null, revoked_at: null };
        }
    });
    const { key, record } = await agentService.createKey("7", { name: " Prod " }, owner);
    assert.match(key, /^dp_live_[A-Za-z0-9_-]{30,}$/);
    assert.equal(saved.keyHash, agentService.hashKey(key));
    assert.notEqual(saved.keyHash, key);
    assert.equal(saved.name, "Prod");
    assert.equal(JSON.stringify(record).includes(key), false);
});

test("createKey refuses a sixth active key and bad names", async (t) => {
    stub(t, projectService, { getProjectById: async () => ({ id: 7, owner_id: 5 }) });
    stub(t, agentRepository, { countActiveKeys: async () => 5 });
    await assert.rejects(agentService.createKey("7", {}, owner), { statusCode: 409 });
    await assert.rejects(agentService.createKey("7", { name: "" }, owner), { statusCode: 400 });
    await assert.rejects(agentService.createKey("7", { name: 5 }, owner), { statusCode: 400 });
});

test("authenticateKey rejects malformed keys without touching the database", async (t) => {
    let lookups = 0;
    stub(t, agentRepository, { findActiveKey: async () => { lookups += 1; return undefined; } });
    for (const bad of [undefined, "", "abc", "dp_live_" + "x".repeat(200), 5]) {
        assert.equal(await agentService.authenticateKey(bad), null);
    }
    assert.equal(lookups, 0);
    assert.equal(await agentService.authenticateKey("dp_live_unknown"), null);
    assert.equal(lookups, 1);
});

test("ingest stores metrics and errors and prunes only sometimes", async (t) => {
    const calls = { metrics: 0, errors: 0, prune: 0 };
    stub(t, agentRepository, {
        insertMetrics: async (id, rows) => { calls.metrics += rows.length; },
        upsertError: async () => { calls.errors += 1; },
        pruneAgentData: async () => { calls.prune += 1; }
    });
    const body = { events: [{ type: "metrics" }, { type: "error", message: "boom" }, { type: "bad" }] };
    const first = await agentService.ingest({ projectId: 7 }, body, { now: () => NOW, random: () => 0.5 });
    assert.deepEqual(first, { accepted: 2, rejected: 1, metrics: 1, errors: 1 });
    assert.equal(calls.prune, 0);
    await agentService.ingest({ projectId: 7 }, body, { now: () => NOW, random: () => 0.01 });
    assert.equal(calls.prune, 1);
});

test("getAgent reports connected only when metrics are recent", async (t) => {
    stub(t, projectService, { getProjectById: async () => ({ id: 7, owner_id: 5 }) });
    const metricsAt = (iso) => [{ recorded_at: new Date(iso), data: { memory: { rssMb: 90 }, requests: { count: 4, p95Ms: 12 } } }];
    let rows = metricsAt("2026-12-19T09:58:00Z");
    stub(t, agentRepository, {
        listRecentMetrics: async () => rows,
        listErrors: async () => [],
        listKeys: async () => []
    });
    assert.equal((await agentService.getAgent("7", owner, { now: () => NOW })).connected, true);
    rows = metricsAt("2026-12-19T09:00:00Z");
    const stale = await agentService.getAgent("7", owner, { now: () => NOW });
    assert.equal(stale.connected, false);
    assert.equal(stale.series[0].rssMb, 90);
    rows = [];
    const none = await agentService.getAgent("7", owner, { now: () => NOW });
    assert.equal(none.connected, false);
    assert.equal(none.latest, null);
});

const startIngest = async (t) => {
    const app = express();
    app.use(express.json());
    app.use("/api/ingest", ingestRoutes);
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}/api/ingest`;
};

test("POST /api/ingest needs a valid key and gives one generic 401", async (t) => {
    stub(t, agentRepository, { findActiveKey: async () => undefined });
    const url = await startIngest(t);
    const attempts = [{}, { Authorization: "Bearer nope" }, { Authorization: "Bearer dp_live_revoked" }];
    for (const headers of attempts) {
        const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{\"events\":[]}" });
        assert.equal(response.status, 401);
        assert.equal((await response.json()).error, "Invalid API key");
    }
});

test("POST /api/ingest accepts events for a valid key", async (t) => {
    const stored = [];
    stub(t, agentRepository, {
        findActiveKey: async () => ({ id: "9", project_id: 7, owner_id: 5 }),
        touchKey: async () => {},
        insertMetrics: async (id, rows) => stored.push(...rows),
        upsertError: async () => {},
        pruneAgentData: async () => {}
    });
    const url = await startIngest(t);
    const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer dp_live_good" },
        body: JSON.stringify({ events: [{ type: "metrics", memory: { rssMb: 50 } }] })
    });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { accepted: 1, rejected: 0 });
    assert.equal(stored.length, 1);

    const bad = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer dp_live_good" },
        body: JSON.stringify({ events: "x" })
    });
    assert.equal(bad.status, 400);
});
