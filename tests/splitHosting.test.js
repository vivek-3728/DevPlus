const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { io } = require("socket.io-client");
const http = require("node:http");

const { createApp } = require("../src/app");
const { createSocketServer, closeSocketServer } = require("../src/realtime/socketServer");

const FRONTEND = "https://devpulse-web.vercel.app";

const start = async (t) => {
    const env = { NODE_ENV: "test", CORS_ALLOWED_ORIGINS: FRONTEND };
    const app = createApp({ env, requestLogger: (req, res, next) => next() });
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return { server, env, base: `http://127.0.0.1:${server.address().port}` };
};

test("a page on the separate frontend host may call the API, including preflight", async (t) => {
    const { base } = await start(t);
    const preflight = await fetch(`${base}/api/projects/7/monitoring`, {
        method: "OPTIONS",
        headers: {
            Origin: FRONTEND,
            "Access-Control-Request-Method": "PUT",
            "Access-Control-Request-Headers": "authorization,content-type"
        }
    });
    assert.ok(preflight.status === 204 || preflight.status === 200);
    assert.equal(preflight.headers.get("access-control-allow-origin"), FRONTEND);
    assert.match(preflight.headers.get("access-control-allow-methods"), /PUT/);
    assert.match(preflight.headers.get("access-control-allow-headers").toLowerCase(), /authorization/);
});

test("the public status endpoint answers the frontend origin and refuses other sites", async (t) => {
    const { base } = await start(t);
    const allowed = await fetch(`${base}/api/status/not-a-real-id`, { headers: { Origin: FRONTEND } });
    assert.equal(allowed.status, 404);
    assert.equal(allowed.headers.get("access-control-allow-origin"), FRONTEND);

    const other = await fetch(`${base}/api/status/not-a-real-id`, { headers: { Origin: "https://evil.example.com" } });
    assert.equal(other.status, 403);
    assert.equal(other.headers.get("access-control-allow-origin"), null);
});

test("realtime connections accept the frontend origin and refuse others", async (t) => {
    const { server, env, base } = await start(t);
    const realtime = createSocketServer({ httpServer: server, env, logger: { info() {}, warn() {}, error() {} } });
    t.after(() => closeSocketServer(realtime.io));
    const attempt = (origin) => new Promise((resolve) => {
        const socket = io(base, { extraHeaders: { Origin: origin }, auth: { token: "x" }, transports: ["polling"], reconnection: false, timeout: 3000 });
        socket.on("connect_error", (error) => { socket.close(); resolve(error.message); });
        socket.on("connect", () => { socket.close(); resolve("connected"); });
    });
    // A bad token is rejected by authentication, which proves the origin check passed.
    assert.notEqual(await attempt(FRONTEND), "connected");
    const refused = await attempt("https://evil.example.com");
    const allowedResult = await attempt(FRONTEND);
    assert.notEqual(refused, allowedResult, "other origins must fail earlier than allowed ones");
});

test("config.js is empty for the bundled setup and the build script validates the API address", () => {
    const config = fs.readFileSync(path.join(__dirname, "..", "public", "config.js"), "utf8");
    assert.match(config, /apiOrigin: ""/);

    const script = path.join(__dirname, "..", "scripts", "write-config.js");
    const run = (value) => spawnSync(process.execPath, [script], { env: { ...process.env, DEVPULSE_API_ORIGIN: value }, encoding: "utf8" });
    for (const bad of ["", "http://example.com", "https://example.com/path", "ftp://x.com", "https://user:pw@example.com", "not a url"]) {
        assert.notEqual(run(bad).status, 0, `rejects ${JSON.stringify(bad)}`);
    }
});
