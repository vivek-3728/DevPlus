const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

const routes = require("../src/routes/projectRoutes");
const errorHandler = require("../src/middleware/errorHandler");
const siteCheckService = require("../src/services/siteCheckService");
const { createProjectEventPublisher, publishSiteCheck } = require("../src/realtime/projectEvents");
const AppError = require("../src/errors/Apperror");
const { getJwtSecret } = require("../src/config/auth");

const startApp = async (publisher) => {
    const app = express();
    app.use(express.json());
    if (publisher) app.set("projectEventPublisher", publisher);
    app.use("/api/projects", routes);
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    return {
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise(resolve => server.close(resolve))
    };
};

const tokenFor = (userId = 31, role = "user") => jwt.sign({ userId, role }, getJwtSecret());
const authorized = (userId, role) => ({
    Authorization: `Bearer ${tokenFor(userId, role)}`,
    "Content-Type": "application/json"
});

const stubService = (t, replacements) => {
    const originals = {};
    for (const [name, fn] of Object.entries(replacements)) {
        originals[name] = siteCheckService[name];
        siteCheckService[name] = fn;
    }
    t.after(() => Object.assign(siteCheckService, originals));
};

test("every site endpoint requires a login", async (t) => {
    const running = await startApp();
    t.after(running.close);
    const endpoints = [
        ["PUT", "/api/projects/1/site"], ["GET", "/api/projects/1/site"],
        ["POST", "/api/projects/1/checks"], ["GET", "/api/projects/1/checks"],
        ["GET", "/api/projects/1/checks/latest"]
    ];
    for (const [method, path] of endpoints) {
        const response = await fetch(`${running.baseUrl}${path}`, { method });
        assert.equal(response.status, 401, `${method} ${path}`);
    }
});

test("PUT /:id/site passes the URL and actor to the service", async (t) => {
    const calls = [];
    stubService(t, {
        setSiteUrl: async (id, url, actor) => {
            calls.push({ id, url, actor });
            return { site: { projectId: 7, url: "https://shop.example.com/" } };
        }
    });
    const running = await startApp();
    t.after(running.close);

    const response = await fetch(`${running.baseUrl}/api/projects/7/site`, {
        method: "PUT",
        headers: authorized(31),
        body: JSON.stringify({ url: "shop.example.com" })
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { projectId: 7, url: "https://shop.example.com/" });
    assert.deepEqual(calls, [{ id: "7", url: "shop.example.com", actor: { userId: 31, role: "user" } }]);
});

test("a missing body still reaches validation instead of crashing", async (t) => {
    stubService(t, {
        setSiteUrl: async (id, url) => {
            assert.equal(url, undefined);
            throw new AppError("URL is required", 400);
        }
    });
    const running = await startApp();
    t.after(running.close);

    const response = await fetch(`${running.baseUrl}/api/projects/7/site`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${tokenFor()}` }
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "URL is required" });
});

test("POST /:id/checks returns 201, the report, and publishes a live event", async (t) => {
    const project = { id: 7, owner_id: 31 };
    const check = { id: 4, status: "up", score: 91, statusCode: 200, responseTimeMs: 120, checkedAt: "now" };
    stubService(t, { runCheckup: async () => ({ project, check }) });
    const events = [];
    const running = await startApp({ siteChecked: (p, c) => events.push([p, c]) });
    t.after(running.close);

    const response = await fetch(`${running.baseUrl}/api/projects/7/checks`, {
        method: "POST",
        headers: authorized(31)
    });
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), check);
    assert.deepEqual(events, [[project, check]]);
});

test("rate limit and not-found errors from the service reach the client", async (t) => {
    stubService(t, {
        runCheckup: async () => { throw new AppError("Please wait 9 seconds before running another checkup", 429); },
        getLatestCheckup: async () => { throw new AppError("No checkup has been run for this project yet", 404); }
    });
    const running = await startApp();
    t.after(running.close);

    const limited = await fetch(`${running.baseUrl}/api/projects/7/checks`, {
        method: "POST", headers: authorized(31)
    });
    assert.equal(limited.status, 429);
    const latest = await fetch(`${running.baseUrl}/api/projects/7/checks/latest`, { headers: authorized(31) });
    assert.equal(latest.status, 404);
});

test("history and latest are separate routes and history receives the query string", async (t) => {
    const seen = [];
    stubService(t, {
        listCheckups: async (id, query, actor) => { seen.push({ id, query, actor }); return { checks: [], total: 0 }; },
        getLatestCheckup: async () => ({ id: 9 })
    });
    const running = await startApp();
    t.after(running.close);

    const history = await fetch(`${running.baseUrl}/api/projects/7/checks?page=2&limit=5`, { headers: authorized(31) });
    assert.equal(history.status, 200);
    assert.deepEqual({ ...seen[0].query }, { page: "2", limit: "5" });
    const latest = await fetch(`${running.baseUrl}/api/projects/7/checks/latest`, { headers: authorized(31) });
    assert.deepEqual(await latest.json(), { id: 9 });
});

test("the live event goes only to the project, its owner and admins, with a safe summary", () => {
    const emitted = [];
    const rooms = [];
    const target = {
        to(room) { rooms.push(room); return target; },
        emit(name, payload) { emitted.push([name, payload]); }
    };
    const publisher = createProjectEventPublisher({ to: room => { rooms.push(room); return target; } });
    publisher.siteChecked(
        { id: 7, owner_id: 31 },
        { id: 4, status: "down", score: 0, statusCode: null, responseTimeMs: null, checkedAt: "t", result: { secret: "full report" } },
        { requestId: "r1" }
    );

    assert.deepEqual(rooms.sort(), ["project:7", "role:admin", "user:31"]);
    assert.equal(emitted[0][0], "site:checked");
    assert.deepEqual(emitted[0][1], {
        projectId: 7,
        check: { id: 4, status: "down", score: 0, statusCode: null, responseTimeMs: null, checkedAt: "t" },
        requestId: "r1"
    });
    assert.doesNotMatch(JSON.stringify(emitted), /full report/);
});

test("a failing live publisher never breaks the REST response", () => {
    const logged = [];
    const request = { app: { get: () => ({ siteChecked: () => { throw new Error("socket down"); } }) } };
    assert.doesNotThrow(() => publishSiteCheck(request, { id: 7 }, {}, { warn: (...args) => logged.push(args) }));
    assert.equal(logged.length, 1);
});

test("GET /overview is not mistaken for a project id", async (t) => {
    stubService(t, { getOverview: async (actor) => ({ sites: [], actor }) });
    const running = await startApp();
    t.after(running.close);

    const response = await fetch(`${running.baseUrl}/api/projects/overview`, { headers: authorized(31) });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).actor, { userId: 31, role: "user" });
});

test("monitoring, test alert and stats endpoints require a login and reach the service", async (t) => {
    const calls = [];
    stubService(t, {
        setMonitoring: async (id, body, actor) => { calls.push(["monitoring", id, { ...body }, actor]); return { monitoring: { intervalMinutes: 15 } }; },
        sendTestAlert: async (id) => { calls.push(["test", id]); return { delivered: true, statusCode: 200 }; },
        getStats: async (id) => { calls.push(["stats", id]); return { uptime: {} }; }
    });
    const running = await startApp();
    t.after(running.close);

    for (const [method, path] of [["PUT", "/api/projects/7/monitoring"], ["POST", "/api/projects/7/monitoring/test"], ["GET", "/api/projects/7/stats"]]) {
        assert.equal((await fetch(`${running.baseUrl}${path}`, { method })).status, 401, path);
    }

    const saved = await fetch(`${running.baseUrl}/api/projects/7/monitoring`, {
        method: "PUT", headers: authorized(31), body: JSON.stringify({ intervalMinutes: 15, webhookUrl: null })
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), { monitoring: { intervalMinutes: 15 } });
    assert.deepEqual(calls[0], ["monitoring", "7", { intervalMinutes: 15, webhookUrl: null }, { userId: 31, role: "user" }]);

    const test1 = await fetch(`${running.baseUrl}/api/projects/7/monitoring/test`, { method: "POST", headers: authorized(31) });
    assert.deepEqual(await test1.json(), { delivered: true, statusCode: 200 });
    const stats = await fetch(`${running.baseUrl}/api/projects/7/stats`, { headers: authorized(31) });
    assert.equal(stats.status, 200);
});
