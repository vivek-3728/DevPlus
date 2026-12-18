const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const projectService = require("../src/services/projectService");
const siteRepository = require("../src/repositories/siteRepository");
const service = require("../src/services/siteVerificationService");
const statusRoutes = require("../src/routes/statusRoutes");
const errorHandler = require("../src/middleware/errorHandler");
const { toSite } = require("../src/services/siteMappers");

const owner = { userId: 5, role: "user" };
const TOKEN = "abc123";
const site = (overrides = {}) => ({
    project_id: 7, url: "https://Shop.Example.com/", verification_token: TOKEN,
    verified_at: null, verified_host: null, status_slug: null, status_public: false,
    created_at: "c", updated_at: "u", ...overrides
});

const stub = (t, target, replacements) => {
    const originals = {};
    for (const [name, fn] of Object.entries(replacements)) {
        originals[name] = target[name];
        target[name] = fn;
    }
    t.after(() => Object.assign(target, originals));
};

const authorize = (t) => stub(t, projectService, { getProjectById: async () => ({ id: 7, owner_id: 5 }) });

// Each test uses a different project id's cooldown by advancing the clock.
let clock = 1_000_000;
const tick = () => (clock += 60_000);

test("instructions give a file address on the site's own origin and a DNS record name", async (t) => {
    authorize(t);
    stub(t, siteRepository, { getSite: async () => site() });
    const info = await service.getVerification("7", owner);
    assert.equal(info.host, "shop.example.com");
    assert.equal(info.file.url, "https://shop.example.com/.well-known/devpulse-verification.txt");
    assert.equal(info.file.content, TOKEN);
    assert.deepEqual(info.dns, { name: "_devpulse.shop.example.com", type: "TXT", value: `devpulse-verification=${TOKEN}` });
    assert.equal(info.verified, false);
});

test("a token is created the first time instructions are requested", async (t) => {
    authorize(t);
    let created = 0;
    stub(t, siteRepository, {
        getSite: async () => site({ verification_token: null }),
        ensureVerificationToken: async (id, token) => { created += 1; assert.match(token, /^[0-9a-f]{36}$/); return site({ verification_token: token }); }
    });
    await service.getVerification("7", owner);
    assert.equal(created, 1);
});

test("verifies by file, only when the exact token is served with status 200", async (t) => {
    authorize(t);
    let marked;
    stub(t, siteRepository, {
        getSite: async () => site(),
        markVerified: async (id, host, token) => { marked = { host, token }; return site({ verified_at: "now", verified_host: host }); }
    });
    const nope = { resolveTxt: async () => { throw new Error("ENODATA"); } };
    await assert.rejects(service.verifyOwnership("7", owner, { ...nope, now: tick, fetchFile: async () => ({ statusCode: 200, body: "something else" }) }), { statusCode: 422 });
    await assert.rejects(service.verifyOwnership("7", owner, { ...nope, now: tick, fetchFile: async () => ({ statusCode: 404, body: TOKEN }) }), { statusCode: 422 });
    await assert.rejects(service.verifyOwnership("7", owner, { ...nope, now: tick, fetchFile: async () => { throw new Error("refused"); } }), { statusCode: 422 });
    const ok = await service.verifyOwnership("7", owner, { ...nope, now: tick, fetchFile: async () => ({ statusCode: 200, body: ` ${TOKEN}\n` }) });
    assert.equal(ok.method, "file");
    assert.deepEqual(marked, { host: "shop.example.com", token: TOKEN });
});

test("verifies by DNS TXT record, including records split into chunks", async (t) => {
    authorize(t);
    stub(t, siteRepository, {
        getSite: async () => site(),
        markVerified: async (id, host) => site({ verified_at: "now", verified_host: host })
    });
    let asked;
    const result = await service.verifyOwnership("7", owner, {
        now: tick,
        fetchFile: async () => { throw new Error("no file"); },
        resolveTxt: async (name) => { asked = name; return [["v=spf1"], ["devpulse-verifi", `cation=${TOKEN}`]]; }
    });
    assert.equal(asked, "_devpulse.shop.example.com");
    assert.equal(result.method, "dns");
});

test("attempts are rate limited per project", async (t) => {
    authorize(t);
    stub(t, siteRepository, { getSite: async () => site() });
    const deps = { fetchFile: async () => ({ statusCode: 404, body: "" }), resolveTxt: async () => [] };
    const at = tick();
    await assert.rejects(service.verifyOwnership("7", owner, { ...deps, now: () => at }), { statusCode: 422 });
    await assert.rejects(service.verifyOwnership("7", owner, { ...deps, now: () => at + 2000 }), { statusCode: 429 });
});

test("verification does not carry over to another host, and mapping reflects that", () => {
    const verified = site({ verified_at: "t", verified_host: "shop.example.com" });
    assert.equal(toSite(verified).verification.verified, true);
    assert.equal(toSite({ ...verified, url: "https://other.example.com/" }).verification.verified, false);
    const published = toSite({ ...verified, status_public: true, status_slug: "abcdefghijkl" });
    assert.deepEqual(published.statusPage, { enabled: true, slug: "abcdefghijkl" });
    assert.equal(toSite({ ...verified, url: "https://other.example.com/", status_public: true, status_slug: "x" }).statusPage.enabled, false);
    assert.equal(JSON.stringify(toSite(verified)).includes(TOKEN), false);
});

test("status page can only be published by a verified owner", async (t) => {
    authorize(t);
    stub(t, siteRepository, { getSite: async () => site() });
    await assert.rejects(service.setStatusPage("7", { enabled: true }, owner), { statusCode: 403 });
    await assert.rejects(service.setStatusPage("7", { enabled: "yes" }, owner), { statusCode: 400 });

    const verified = site({ verified_at: "t", verified_host: "shop.example.com" });
    let slug;
    stub(t, siteRepository, {
        getSite: async () => verified,
        setStatusPage: async (id, enabled, newSlug) => { slug = newSlug; return { ...verified, status_public: enabled, status_slug: newSlug }; }
    });
    const result = await service.setStatusPage("7", { enabled: true }, owner);
    assert.match(slug, /^[A-Za-z0-9_-]{12}$/);
    assert.equal(result.statusPage.enabled, true);
});

test("public status returns only status, uptime and incident times", async (t) => {
    const now = Date.parse("2026-12-19T12:00:00Z");
    const at = (minutes) => new Date(now - minutes * 60000);
    stub(t, siteRepository, {
        findPublicBySlug: async (slug) => slug === "abcdefghijkl" ? { project_id: 7, url: "https://shop.example.com/private/path?token=1", name: "Shop" } : undefined,
        listStatusSeries: async () => [
            { status: "up", response_time_ms: 100, checked_at: at(30) },
            { status: "down", response_time_ms: null, checked_at: at(20) },
            { status: "up", response_time_ms: 100, checked_at: at(10) }
        ]
    });
    const status = await service.getPublicStatus("abcdefghijkl", { now: () => now });
    assert.equal(status.name, "Shop");
    assert.equal(status.host, "shop.example.com");
    assert.equal(status.status, "up");
    assert.equal(status.incidents.length, 1);
    const json = JSON.stringify(status);
    for (const secret of ["private", "token", "score", "response"]) assert.equal(json.includes(secret), false, secret);
    for (const bad of ["short", "abcdefghijkl!", "x".repeat(40), undefined, "unknownslug1"]) {
        await assert.rejects(service.getPublicStatus(bad, { now: () => now }), { statusCode: 404 });
    }
});

test("GET /api/status/:slug is public, cached briefly and kept out of search", async (t) => {
    stub(t, siteRepository, {
        findPublicBySlug: async () => ({ project_id: 7, url: "https://shop.example.com/", name: "Shop" }),
        listStatusSeries: async () => []
    });
    const app = express();
    app.use("/api/status", statusRoutes);
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}/api/status`;
    const response = await fetch(`${base}/abcdefghijkl`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /max-age=30/);
    assert.equal(response.headers.get("x-robots-tag"), "noindex");
    assert.equal((await response.json()).status, "unknown");
    assert.equal((await fetch(`${base}/not-a-slug`)).status, 404);
});
