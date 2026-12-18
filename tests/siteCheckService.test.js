const test = require("node:test");
const assert = require("node:assert/strict");

const projectService = require("../src/services/projectService");
const siteRepository = require("../src/repositories/siteRepository");
const service = require("../src/services/siteCheckService");

const owner = { userId: 5, role: "user" };
const project = { id: 7, name: "Shop", environment: "production", owner_id: 5 };

const stub = (t, target, replacements) => {
    const originals = {};
    for (const [name, fn] of Object.entries(replacements)) {
        originals[name] = target[name];
        target[name] = fn;
    }
    t.after(() => Object.assign(target, originals));
};

const row = (overrides = {}) => ({
    id: "11", project_id: 7, url: "https://shop.example.com/", status: "up", score: 90,
    status_code: 200, response_time_ms: 150, checked_at: new Date("2026-12-01T00:00:00Z"),
    result: { status: "up" }, ...overrides
});

test("setSiteUrl authorizes, validates, resolves and stores a normalized URL", async (t) => {
    const stored = [];
    stub(t, projectService, { getProjectById: async (id, actor) => {
        assert.deepEqual(actor, owner);
        return project;
    } });
    stub(t, siteRepository, { upsertSite: async (projectId, url) => {
        stored.push({ projectId, url });
        return { project_id: projectId, url, created_at: "c", updated_at: "u" };
    } });
    const resolved = [];
    const result = await service.setSiteUrl("7", "Shop.Example.com/#top", owner, {
        resolve: async (hostname) => { resolved.push(hostname); }
    });

    assert.deepEqual(stored, [{ projectId: 7, url: "https://shop.example.com/" }]);
    assert.deepEqual(resolved, ["shop.example.com"]);
    assert.equal(result.site.url, "https://shop.example.com/");
});

test("setSiteUrl rejects private targets without touching the database", async (t) => {
    let writes = 0;
    stub(t, projectService, { getProjectById: async () => project });
    stub(t, siteRepository, { upsertSite: async () => { writes += 1; } });

    for (const bad of ["http://localhost", "http://169.254.169.254/", "ftp://example.com", ""]) {
        await assert.rejects(service.setSiteUrl("7", bad, owner, { resolve: async () => {} }),
            error => error.statusCode === 400);
    }
    await assert.rejects(
        service.setSiteUrl("7", "rebind.example.com", owner, {
            resolve: async () => { throw Object.assign(new Error("Private or reserved"), { statusCode: 400 }); }
        }),
        /Private or reserved/
    );
    assert.equal(writes, 0);
});

test("a user who cannot see the project cannot use any site operation", async (t) => {
    const forbidden = Object.assign(new Error("Forbidden"), { statusCode: 403 });
    stub(t, projectService, { getProjectById: async () => { throw forbidden; } });
    stub(t, siteRepository, {
        getSite: async () => { throw new Error("must not be reached"); },
        listChecks: async () => { throw new Error("must not be reached"); },
        getLatestCheck: async () => { throw new Error("must not be reached"); }
    });
    const other = { userId: 99, role: "user" };

    await assert.rejects(service.getSiteUrl("7", other), /Forbidden/);
    await assert.rejects(service.runCheckup("7", other), /Forbidden/);
    await assert.rejects(service.listCheckups("7", {}, other), /Forbidden/);
    await assert.rejects(service.getLatestCheckup("7", other), /Forbidden/);
});

test("runCheckup needs a saved URL, then stores and returns the report", async (t) => {
    stub(t, projectService, { getProjectById: async () => project });
    let site;
    const inserted = [];
    stub(t, siteRepository, {
        getSite: async () => site,
        getLatestCheck: async () => undefined,
        insertCheck: async (projectId, check) => {
            inserted.push({ projectId, check });
            return row({ status: check.status, score: check.score });
        }
    });

    await assert.rejects(service.runCheckup("7", owner), error => error.statusCode === 409);

    site = { project_id: 7, url: "https://shop.example.com/" };
    const report = { status: "up", score: 88, statusCode: 200, responseTimeMs: 140, issues: [] };
    const outcome = await service.runCheckup("7", owner, { check: async (url) => {
        assert.equal(url, "https://shop.example.com/");
        return report;
    } });

    assert.equal(outcome.check.score, 88);
    assert.equal(outcome.check.id, 11);
    assert.deepEqual(inserted[0].check.result, report);
    assert.equal(inserted[0].projectId, 7);
});

test("checkups are rate limited per project and cannot overlap", async (t) => {
    stub(t, projectService, { getProjectById: async () => project });
    let latest = { checked_at: new Date(1_000_000) };
    stub(t, siteRepository, {
        getSite: async () => ({ project_id: 7, url: "https://shop.example.com/" }),
        getLatestCheck: async () => latest,
        insertCheck: async () => row()
    });

    await assert.rejects(
        service.runCheckup("7", owner, { now: () => 1_000_000 + 5_000, check: async () => ({}) }),
        error => error.statusCode === 429 && /10 seconds/.test(error.message)
    );

    latest = { checked_at: new Date(1_000_000) };
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const first = service.runCheckup("7", owner, {
        now: () => 1_000_000 + service.COOLDOWN_MS + 1,
        check: async () => { await gate; return { status: "up", score: 1 }; }
    });
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(
        service.runCheckup("7", owner, {
            now: () => 1_000_000 + service.COOLDOWN_MS + 1,
            check: async () => ({})
        }),
        error => error.statusCode === 409
    );
    release();
    await first;
});

test("a failed checkup releases the project so it can be retried", async (t) => {
    stub(t, projectService, { getProjectById: async () => project });
    stub(t, siteRepository, {
        getSite: async () => ({ project_id: 7, url: "https://shop.example.com/" }),
        getLatestCheck: async () => undefined,
        insertCheck: async () => row()
    });

    await assert.rejects(
        service.runCheckup("7", owner, { check: async () => { throw new Error("network"); } }),
        /network/
    );
    const retry = await service.runCheckup("7", owner, { check: async () => ({ status: "up", score: 1 }) });
    assert.equal(retry.check.id, 11);
});

test("history validates paging and maps database rows", async (t) => {
    stub(t, projectService, { getProjectById: async () => project });
    const seen = [];
    stub(t, siteRepository, {
        listChecks: async (projectId, paging) => {
            seen.push(paging);
            return { total: 45, checks: [row(), row({ id: "10" })] };
        },
        getLatestCheck: async () => undefined
    });

    const page = await service.listCheckups("7", { page: "2", limit: "20" }, owner);
    assert.deepEqual(seen[0], { limit: 20, offset: 20 });
    assert.equal(page.totalPages, 3);
    assert.deepEqual(page.checks.map(check => check.id), [11, 10]);
    assert.equal(page.checks[0].projectId, 7);

    for (const query of [{ page: "0" }, { limit: "101" }, { limit: "abc" }, { page: ["1", "2"] }]) {
        await assert.rejects(service.listCheckups("7", query, owner), error => error.statusCode === 400);
    }
    await assert.rejects(service.getLatestCheckup("7", owner), error => error.statusCode === 404);
});

test("overview scopes to the owner unless the actor is an admin and maps rows", async (t) => {
    const calls = [];
    stub(t, siteRepository, { listOverview: async (options) => {
        calls.push(options);
        return [
            { id: 2, name: "B", environment: "production", url: "https://b.example.com/",
              check_id: "9", status: "up", score: 95, status_code: 200,
              response_time_ms: 90, checked_at: "t" },
            { id: 1, name: "A", environment: "development", url: null, check_id: null }
        ];
    } });

    const result = await service.getOverview(owner);
    await service.getOverview({ userId: 1, role: "admin" });

    assert.deepEqual(calls.map(call => call.ownerId), [5, undefined]);
    assert.equal(result.sites[0].latestCheck.id, 9);
    assert.deepEqual(result.sites[1], {
        projectId: 1, name: "A", environment: "development", url: null,
        intervalMinutes: null, latestCheck: null
    });
});

// ---- monitoring settings, test alerts and stats ----------------------------

const monitoredSite = (overrides = {}) => ({
    project_id: 7, url: "https://shop.example.com/", check_interval_minutes: null,
    webhook_url: null, created_at: "c", updated_at: "u", next_check_at: null,
    verified_at: "v", verified_host: "shop.example.com", ...overrides
});

test("monitoring needs a saved site and only accepts the supported intervals", async (t) => {
    stub(t, projectService, { getProjectById: async () => project });
    let site;
    const updates = [];
    stub(t, siteRepository, {
        getSite: async () => site,
        countMonitoredByOwner: async () => 0,
        updateMonitoring: async (projectId, values) => { updates.push(values); return monitoredSite({ check_interval_minutes: values.intervalMinutes }); }
    });

    await assert.rejects(service.setMonitoring("7", { intervalMinutes: 15 }, owner), error => error.statusCode === 409);

    site = monitoredSite();
    for (const bad of [1, 7, "15", 15.5, -5, 0, undefined]) {
        await assert.rejects(service.setMonitoring("7", { intervalMinutes: bad }, owner),
            error => error.statusCode === 400, String(bad));
    }
    const result = await service.setMonitoring("7", { intervalMinutes: 15 }, owner);
    assert.equal(result.monitoring.intervalMinutes, 15);
    assert.deepEqual(updates[0], { intervalMinutes: 15, webhookUrl: null });
});

test("fields left out stay unchanged and null turns them off", async (t) => {
    stub(t, projectService, { getProjectById: async () => project });
    const updates = [];
    stub(t, siteRepository, {
        getSite: async () => monitoredSite({ check_interval_minutes: 30, webhook_url: "https://hooks.example.com/keep" }),
        countMonitoredByOwner: async () => 99,
        updateMonitoring: async (projectId, values) => { updates.push(values); return monitoredSite(); }
    });

    await service.setMonitoring("7", { webhookUrl: null }, owner);
    await service.setMonitoring("7", { intervalMinutes: null }, owner);
    await service.setMonitoring("7", { webhookUrl: "" }, owner);
    await service.setMonitoring("7", {}, owner);
    assert.deepEqual(updates, [
        { intervalMinutes: 30, webhookUrl: null },
        { intervalMinutes: null, webhookUrl: "https://hooks.example.com/keep" },
        { intervalMinutes: 30, webhookUrl: null },
        { intervalMinutes: 30, webhookUrl: "https://hooks.example.com/keep" }
    ]);
});

test("webhook addresses are validated and resolved before they are stored", async (t) => {
    stub(t, projectService, { getProjectById: async () => project });
    const updates = [];
    stub(t, siteRepository, {
        getSite: async () => monitoredSite(),
        countMonitoredByOwner: async () => 0,
        updateMonitoring: async (projectId, values) => { updates.push(values); return monitoredSite(); }
    });
    const resolved = [];
    const resolve = async (hostname) => { resolved.push(hostname); };

    await service.setMonitoring("7", { webhookUrl: "https://hooks.slack.com/services/T0/B0/xyz" }, owner, { resolve });
    assert.deepEqual(resolved, ["hooks.slack.com"]);
    assert.equal(updates[0].webhookUrl, "https://hooks.slack.com/services/T0/B0/xyz");

    for (const bad of ["http://hooks.example.com/x", "https://localhost/x", "https://10.0.0.1/x", 42]) {
        await assert.rejects(service.setMonitoring("7", { webhookUrl: bad }, owner, { resolve }),
            error => error.statusCode === 400, String(bad));
    }
    await assert.rejects(
        service.setMonitoring("7", { webhookUrl: "https://rebind.example.com/x" }, owner, {
            resolve: async () => { throw Object.assign(new Error("Private or reserved addresses cannot be checked"), { statusCode: 400 }); }
        }),
        /Private or reserved/
    );
    assert.equal(updates.length, 1);
});

test("each person can monitor a limited number of sites automatically; admins are exempt", async (t) => {
    stub(t, projectService, { getProjectById: async () => project });
    let used = 10;
    stub(t, siteRepository, {
        getSite: async () => monitoredSite(),
        countMonitoredByOwner: async () => used,
        updateMonitoring: async () => monitoredSite({ check_interval_minutes: 5 })
    });

    await assert.rejects(service.setMonitoring("7", { intervalMinutes: 5 }, owner),
        error => error.statusCode === 409 && /up to 10/.test(error.message));
    const admin = { userId: 1, role: "admin" };
    assert.equal((await service.setMonitoring("7", { intervalMinutes: 5 }, admin)).monitoring.intervalMinutes, 5);

    // Changing the interval of a site that is already monitored never hits the limit.
    stub(t, siteRepository, { getSite: async () => monitoredSite({ check_interval_minutes: 60 }) });
    assert.ok(await service.setMonitoring("7", { intervalMinutes: 15 }, owner));
});

test("a test alert needs a webhook, reports delivery honestly, and is rate limited", async (t) => {
    stub(t, projectService, { getProjectById: async () => project });
    let site = monitoredSite();
    stub(t, siteRepository, { getSite: async () => site });

    await assert.rejects(service.sendTestAlert("7", owner), error => error.statusCode === 409);

    site = monitoredSite({ webhook_url: "https://hooks.example.com/secret-token" });
    const sent = [];
    let clock = 1_000_000;
    const notify = async (url, payload) => { sent.push({ url, payload }); return { delivered: true, statusCode: 200 }; };
    assert.deepEqual(await service.sendTestAlert("7", owner, { notify, now: () => clock }), { delivered: true, statusCode: 200 });
    assert.equal(sent[0].payload.event, "test");
    assert.match(sent[0].payload.text, /Shop/);

    await assert.rejects(service.sendTestAlert("7", owner, { notify, now: () => clock + 2000 }),
        error => error.statusCode === 429);

    clock += 60_000;
    const broken = await service.sendTestAlert("7", owner, {
        notify: async () => { throw new Error("getaddrinfo ENOTFOUND hooks.example.com secret-token"); },
        now: () => clock
    });
    assert.deepEqual(broken, { delivered: false, statusCode: null });
});

test("stats are computed from the project's recent history only after authorization", async (t) => {
    const seen = [];
    stub(t, projectService, { getProjectById: async () => project });
    stub(t, siteRepository, { listStatusSeries: async (projectId, days) => {
        seen.push({ projectId, days });
        return [{ status: "up", response_time_ms: 200, checked_at: new Date(1_000_000 - 1000) }];
    } });

    const stats = await service.getStats("7", owner, { now: () => 1_000_000 });
    assert.deepEqual(seen, [{ projectId: 7, days: 30 }]);
    assert.equal(stats.uptime.last24h.uptimePercent, 100);
    assert.equal(stats.averageResponseMs24h, 200);

    stub(t, projectService, { getProjectById: async () => { throw Object.assign(new Error("Forbidden"), { statusCode: 403 }); } });
    await assert.rejects(service.getStats("7", { userId: 9, role: "user" }), /Forbidden/);
});

test("scheduled checks need verified ownership of the saved host", async (t) => {
    stub(t, projectService, { getProjectById: async () => project });
    stub(t, siteRepository, {
        countMonitoredByOwner: async () => 0,
        updateMonitoring: async () => monitoredSite({ check_interval_minutes: 15 })
    });
    for (const overrides of [{ verified_at: null }, { verified_host: "old.example.com" }]) {
        stub(t, siteRepository, { getSite: async () => monitoredSite(overrides) });
        await assert.rejects(service.setMonitoring("7", { intervalMinutes: 15 }, owner), { statusCode: 403 });
    }
    // Turning checks off, or saving only a webhook, never needs verification.
    stub(t, siteRepository, { getSite: async () => monitoredSite({ verified_at: null }) });
    assert.ok(await service.setMonitoring("7", { intervalMinutes: null }, owner));
});
