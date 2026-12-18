const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { runSiteCheck, evaluate, gradeFor, describeNetworkError } = require("../src/services/siteChecker");

const NOW = Date.parse("2026-12-01T00:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const goodHeaders = {
    "strict-transport-security": "max-age=31536000",
    "content-security-policy": "default-src 'self'",
    "x-content-type-options": "nosniff",
    "x-frame-options": "SAMEORIGIN",
    "referrer-policy": "no-referrer",
    "permissions-policy": "geolocation=()"
};
const goodFacts = (overrides = {}) => ({
    reachable: true,
    statusCode: 200,
    responseTimeMs: 200,
    headers: goodHeaders,
    finalUrl: "https://example.com/",
    hops: [],
    tls: {
        authorized: true,
        authorizationError: null,
        certificate: { validTo: new Date(NOW + 90 * DAY).toISOString() }
    },
    httpRedirectsToHttps: true,
    page: { title: "Home", hasMetaDescription: true, hasViewport: true, hasLanguage: true },
    ...overrides
});
const codes = result => result.issues.map(issue => issue.code);

test("a well configured site scores 100 and is up", () => {
    const result = evaluate(goodFacts(), NOW);
    assert.equal(result.score, 100);
    assert.equal(result.grade, "A");
    assert.equal(result.status, "up");
    assert.deepEqual(result.issues, []);
    assert.equal(result.securityHeaders.missing.length, 0);
});

test("an unreachable site is down with a score of 0", () => {
    const result = evaluate({ reachable: false, error: { code: "dns", message: "The domain name could not be resolved." } }, NOW);
    assert.equal(result.status, "down");
    assert.equal(result.score, 0);
    assert.equal(result.grade, "F");
    assert.deepEqual(codes(result), ["unreachable_dns"]);
});

test("server errors mean down and client errors mean degraded", () => {
    assert.equal(evaluate(goodFacts({ statusCode: 503 }), NOW).status, "down");
    assert.equal(evaluate(goodFacts({ statusCode: 404 }), NOW).status, "degraded");
});

test("certificate expiry is graded by how soon it expires", () => {
    const expiring = days => evaluate(goodFacts({
        tls: { authorized: true, certificate: { validTo: new Date(NOW + days * DAY).toISOString() } }
    }), NOW);
    assert.ok(codes(expiring(3)).includes("certificate_expiring_soon"));
    assert.ok(codes(expiring(20)).includes("certificate_expiring"));
    assert.equal(codes(expiring(60)).length, 0);
    const expired = expiring(-2);
    assert.ok(codes(expired).includes("certificate_expired"));
    assert.equal(expired.status, "degraded");
});

test("an untrusted certificate and missing https redirect are reported", () => {
    const untrusted = evaluate(goodFacts({
        tls: { authorized: false, authorizationError: "DEPTH_ZERO_SELF_SIGNED_CERT", certificate: null }
    }), NOW);
    assert.ok(codes(untrusted).includes("certificate_invalid"));
    assert.match(untrusted.issues[0].message, /DEPTH_ZERO_SELF_SIGNED_CERT/);

    assert.ok(codes(evaluate(goodFacts({ httpRedirectsToHttps: false }), NOW)).includes("http_not_redirected"));
    assert.equal(codes(evaluate(goodFacts({ httpRedirectsToHttps: null }), NOW)).includes("http_not_redirected"), false);
});

test("plain http is a critical finding and skips the HSTS requirement", () => {
    const result = evaluate(goodFacts({
        finalUrl: "http://example.com/",
        tls: null,
        headers: { ...goodHeaders, "strict-transport-security": undefined }
    }), NOW);
    assert.ok(codes(result).includes("no_https"));
    assert.equal(codes(result).includes("missing_strict-transport-security"), false);
});

test("missing security headers are listed with fixes; CSP frame-ancestors satisfies X-Frame-Options", () => {
    const result = evaluate(goodFacts({ headers: {} }), NOW);
    assert.equal(result.securityHeaders.missing.length, 6);
    assert.ok(result.issues.every(issue => issue.fix));

    const withCsp = evaluate(goodFacts({
        headers: { ...goodHeaders, "x-frame-options": undefined, "content-security-policy": "frame-ancestors 'none'" }
    }), NOW);
    assert.equal(withCsp.securityHeaders.missing.includes("X-Frame-Options"), false);
});

test("information leaks, cookie flags and slow responses are found", () => {
    const result = evaluate(goodFacts({
        headers: {
            ...goodHeaders,
            "x-powered-by": "Express",
            server: "nginx/1.18.0",
            "set-cookie": ["sid=abc123; Path=/", "ok=1; Secure; HttpOnly"]
        },
        responseTimeMs: 4200
    }), NOW);
    assert.deepEqual(
        codes(result).sort(),
        ["cookie_flags", "server_version", "very_slow", "x_powered_by"]
    );
    assert.match(result.issues.find(i => i.code === "cookie_flags").message, /sid/);
    assert.doesNotMatch(JSON.stringify(result), /abc123/);
    assert.equal(result.status, "degraded");
});

test("page problems are reported and redirect chains are noted", () => {
    const result = evaluate(goodFacts({
        page: { title: null, hasMetaDescription: false, hasViewport: false },
        hops: [{}, {}, {}]
    }), NOW);
    assert.deepEqual(
        codes(result).sort(),
        ["many_redirects", "missing_description", "missing_title", "missing_viewport"]
    );
});

test("grades follow the score bands and network errors get readable text", () => {
    assert.deepEqual([95, 85, 75, 55, 10].map(gradeFor), ["A", "B", "C", "D", "F"]);
    assert.equal(describeNetworkError({ code: "ENOTFOUND" }).code, "dns");
    assert.equal(describeNetworkError({ code: "ECONNREFUSED" }).code, "refused");
    assert.equal(describeNetworkError({ code: "ETIMEDOUT" }).code, "timeout");
    assert.equal(describeNetworkError({ code: "ERR_SSL_WRONG_VERSION_NUMBER" }).code, "tls");
    assert.equal(describeNetworkError(new Error("boom")).code, "unreachable");
});

// ---- end-to-end against a real local server --------------------------------

const startServer = async (handler) => {
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return {
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); })
    };
};
const local = { unsafeAllowPrivateNetwork: true };

test("checks a real page, records headers, title and the health endpoint", async (t) => {
    const site = await startServer((req, res) => {
        if (req.url === "/health") return res.writeHead(200).end("ok");
        res.writeHead(200, { "Content-Type": "text/html", "X-Powered-By": "Express" });
        res.end("<!doctype html><html lang='en'><head><title> My   App </title>"
            + "<meta name='description' content='hi'><meta name='viewport' content='x'></head></html>");
    });
    t.after(site.close);

    const result = await runSiteCheck(site.url, local);
    assert.equal(result.reachable, true);
    assert.equal(result.statusCode, 200);
    assert.equal(result.page.title, "My App");
    assert.equal(result.page.hasMetaDescription, true);
    assert.equal(result.health.statusCode, 200);
    assert.equal(result.https.enabled, false);
    assert.ok(codes(result).includes("no_https"));
    assert.ok(codes(result).includes("x_powered_by"));
    assert.ok(result.responseTimeMs >= 0);
    assert.ok(Date.parse(result.checkedAt) > 0);
});

test("follows redirects and records each hop", async (t) => {
    const site = await startServer((req, res) => {
        if (req.url === "/") return res.writeHead(301, { Location: "/a" }).end();
        if (req.url === "/a") return res.writeHead(302, { Location: "/b" }).end();
        res.writeHead(200, { "Content-Type": "text/html" }).end("<title>Done</title>");
    });
    t.after(site.close);

    const result = await runSiteCheck(site.url, local);
    assert.equal(result.statusCode, 200);
    assert.equal(result.redirects.length, 2);
    assert.match(result.finalUrl, /\/b$/);
    assert.equal(result.page.title, "Done");
});

test("stops after too many redirects", async (t) => {
    const site = await startServer((req, res) => res.writeHead(302, { Location: "/loop" }).end());
    t.after(site.close);

    const result = await runSiteCheck(site.url, local);
    assert.ok(codes(result).includes("redirect_loop"));
    assert.equal(result.status, "degraded");
});

test("a 500 page is down and a closed port is reported as unreachable", async (t) => {
    const site = await startServer((req, res) => res.writeHead(500).end("boom"));
    t.after(site.close);
    const broken = await runSiteCheck(site.url, local);
    assert.equal(broken.status, "down");
    assert.equal(broken.statusCode, 500);

    const closed = await startServer(() => {});
    const url = closed.url;
    await closed.close();
    const refused = await runSiteCheck(url, local);
    assert.equal(refused.reachable, false);
    assert.equal(refused.status, "down");
    assert.deepEqual(codes(refused), ["unreachable_refused"]);
});

test("a site that never answers times out instead of hanging", async (t) => {
    const site = await startServer(() => { /* never respond */ });
    t.after(site.close);

    const startedAt = Date.now();
    const result = await runSiteCheck(site.url, { ...local, timeoutMs: 300 });
    assert.equal(result.reachable, false);
    assert.deepEqual(codes(result), ["unreachable_timeout"]);
    assert.ok(Date.now() - startedAt < 3000);
});

test("huge responses are cut off at the size limit", async (t) => {
    const site = await startServer((req, res) => {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<title>Big</title>${"x".repeat(2 * 1024 * 1024)}`);
    });
    t.after(site.close);

    const result = await runSiteCheck(site.url, local);
    assert.equal(result.page.truncated, true);
    assert.ok(result.page.bytes < 2 * 1024 * 1024);
});

test("without the test bypass, private targets are refused", async () => {
    await assert.rejects(runSiteCheck("http://127.0.0.1/"), /Private or reserved/);
    await assert.rejects(runSiteCheck("http://localhost"), /Only public websites/);
    await assert.rejects(runSiteCheck("http://169.254.169.254/latest/meta-data"), /Private or reserved/);
});

test("https flow uses TLS facts from the injected fetcher and probes plain http", async () => {
    const calls = [];
    const fakeFetch = async (url) => {
        calls.push(url.href);
        if (url.protocol === "http:") {
            return { statusCode: 301, headers: { location: "https://example.com/" }, body: "", bytesRead: 0 };
        }
        if (url.pathname === "/health") {
            return { statusCode: 200, headers: {}, body: "ok", bytesRead: 2 };
        }
        return {
            statusCode: 200,
            headers: { ...goodHeaders, "content-type": "text/html" },
            body: "<html lang='en'><title>T</title><meta name='description' content='d'><meta name='viewport' content='v'>",
            bytesRead: 100,
            truncated: false,
            firstByteMs: 120,
            tls: {
                protocol: "TLSv1.3",
                authorized: true,
                authorizationError: null,
                certificate: {
                    subject: "example.com", issuer: "Let's Encrypt",
                    validFrom: new Date(NOW - DAY).toISOString(),
                    validTo: new Date(NOW + 60 * DAY).toISOString()
                }
            }
        };
    };

    // The injected fetcher means no real DNS lookup is needed, so a fixed public
    // address in the URL keeps the guard satisfied.
    const result = await runSiteCheck("https://example.com", { fetchPage: fakeFetch, now: () => NOW });
    assert.equal(result.score, 100);
    assert.equal(result.https.trusted, true);
    assert.equal(result.https.certificate.daysRemaining, 60);
    assert.equal(result.https.httpRedirectsToHttps, true);
    assert.equal(result.health.statusCode, 200);
    assert.ok(calls.includes("http://example.com/"));
});
