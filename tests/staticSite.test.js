const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createApp } = require("../src/app");

const startApp = async (nodeEnv) => {
    const app = createApp({
        env: { NODE_ENV: nodeEnv },
        requestLogger: (req, res, next) => next()
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    return {
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise(resolve => server.close(resolve))
    };
};

test("the web app files are served from the same server", async (t) => {
    const running = await startApp("test");
    t.after(running.close);

    const page = await fetch(`${running.baseUrl}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    assert.match(await page.text(), /<script src="\/app\.js">/);

    for (const [file, type] of [
        ["/app.js", /javascript/], ["/styles.css", /text\/css/], ["/vendor/socket.io.min.js", /javascript/]
    ]) {
        const response = await fetch(`${running.baseUrl}${file}`);
        assert.equal(response.status, 200, file);
        assert.match(response.headers.get("content-type"), type, file);
    }
});

test("API routes still win over static files and unknown API paths are not the web page", async (t) => {
    const running = await startApp("test");
    t.after(running.close);

    const health = await fetch(`${running.baseUrl}/api/health`);
    assert.equal((await health.json()).status, "ok");

    const unknown = await fetch(`${running.baseUrl}/api/nothing-here`);
    assert.equal(unknown.status, 404);
    assert.doesNotMatch(unknown.headers.get("content-type") || "", /text\/html; charset=utf-8.*DevPulse/);
});

test("the page is compatible with Helmet's script policy: no inline scripts or handlers", () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
    const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
        .filter(([, attributes, body]) => !/\bsrc=/.test(attributes) || body.trim());
    assert.deepEqual(inlineScripts, []);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i);

    const script = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
    assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|document\.write|eval\(/);
});

test("scripts are limited to this origin and https upgrading only applies in production", async (t) => {
    const development = await startApp("development");
    t.after(development.close);
    const devPolicy = (await fetch(`${development.baseUrl}/`)).headers.get("content-security-policy");
    assert.match(devPolicy, /script-src 'self'/);
    assert.match(devPolicy, /script-src-attr 'none'/);
    assert.doesNotMatch(devPolicy, /upgrade-insecure-requests/);

    const production = await startApp("production");
    t.after(production.close);
    const prodPolicy = (await fetch(`${production.baseUrl}/`)).headers.get("content-security-policy");
    assert.match(prodPolicy, /script-src 'self'/);
    assert.match(prodPolicy, /upgrade-insecure-requests/);
});

test("the public status page is served at /status/:slug with no search indexing", async (t) => {
    const running = await startApp("test");
    t.after(running.close);
    const response = await fetch(`${running.baseUrl}/status/abcdefghijkl`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-robots-tag"), "noindex");
    const html = await response.text();
    assert.match(html, /status\.js/);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
});
