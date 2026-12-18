// Runs a passive health checkup against one public website.
//
// "Passive" means it only does what an ordinary visitor's browser does: load the
// home page, follow redirects, and read the response. It never submits forms,
// guesses paths to attack, or sends anything but plain GET requests. Every
// request goes through the SSRF guard (see utils/ssrfGuard.js).
const http = require("node:http");
const https = require("node:https");
const {
    parseTargetUrl,
    createGuardedLookup
} = require("../utils/ssrfGuard");

const USER_AGENT = "DevPulseChecker/1.0 (passive website checkup)";
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Networking
// ---------------------------------------------------------------------------

const readTlsDetails = (socket) => {
    const certificate = socket?.getPeerCertificate?.();
    const base = {
        protocol: socket?.getProtocol?.() ?? null,
        authorized: socket?.authorized === true,
        authorizationError: socket?.authorizationError
            ? String(socket.authorizationError)
            : null,
        certificate: null
    };
    if (!certificate || !certificate.valid_to) return base;

    const validFrom = new Date(certificate.valid_from);
    const validTo = new Date(certificate.valid_to);
    return {
        ...base,
        certificate: {
            subject: certificate.subject?.CN ?? null,
            issuer: certificate.issuer?.O ?? certificate.issuer?.CN ?? null,
            validFrom: Number.isNaN(validFrom.getTime()) ? null : validFrom.toISOString(),
            validTo: Number.isNaN(validTo.getTime()) ? null : validTo.toISOString()
        }
    };
};

/**
 * One HTTP(S) request. Certificates are inspected rather than enforced
 * (rejectUnauthorized: false) so a site with a broken certificate produces a
 * report instead of an opaque failure; nothing sensitive is ever sent.
 */
const fetchOnce = (url, {
    method = "GET",
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = MAX_BODY_BYTES,
    lookup
} = {}) => new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    const startedAt = process.hrtime.bigint();
    const elapsedMs = () => Number(process.hrtime.bigint() - startedAt) / 1e6;
    let settled = false;
    let request;

    const settle = (action, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        action(value);
    };

    const deadline = setTimeout(() => {
        request?.destroy(Object.assign(new Error("Timed out"), { code: "ETIMEDOUT" }));
    }, timeoutMs);

    request = transport.request(url, {
        method,
        agent: false,
        lookup,
        rejectUnauthorized: false,
        headers: {
            "User-Agent": USER_AGENT,
            Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
            // Identity encoding keeps the page text readable without a decoder.
            "Accept-Encoding": "identity"
        }
    }, (response) => {
        const firstByteMs = elapsedMs();
        const tls = url.protocol === "https:" ? readTlsDetails(response.socket) : null;
        const chunks = [];
        let bytesRead = 0;
        let truncated = false;

        response.on("data", (chunk) => {
            bytesRead += chunk.length;
            if (bytesRead <= maxBytes) {
                chunks.push(chunk);
            } else {
                truncated = true;
                response.destroy();
            }
        });
        response.on("error", error => settle(reject, error));
        response.on("close", () => settle(resolve, {
            statusCode: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
            bytesRead,
            truncated,
            firstByteMs,
            totalMs: elapsedMs(),
            tls
        }));
    });

    request.on("error", error => settle(reject, error));
    request.end();
});

const describeNetworkError = (error) => {
    const code = error?.code ?? "UNKNOWN";
    if (code === "DNS_FAILURE" || code === "ENOTFOUND" || code === "EAI_AGAIN") {
        return { code: "dns", message: "The domain name could not be resolved." };
    }
    if (code === "ECONNREFUSED") {
        return { code: "refused", message: "The server refused the connection." };
    }
    if (code === "ETIMEDOUT" || code === "ESOCKETTIMEDOUT") {
        return { code: "timeout", message: "The site did not respond in time." };
    }
    if (code === "ECONNRESET" || code === "EPIPE") {
        return { code: "reset", message: "The connection was reset by the server." };
    }
    if (/^ERR_SSL|^EPROTO|^ERR_TLS|^ERR_OSSL/.test(String(code))) {
        return { code: "tls", message: "The secure (TLS) handshake failed." };
    }
    return { code: "unreachable", message: "The site could not be reached." };
};

// ---------------------------------------------------------------------------
// Page inspection
// ---------------------------------------------------------------------------

const readTitle = (html) => {
    const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    if (!match) return null;
    const text = match[1].replace(/\s+/g, " ").trim().slice(0, 200);
    return text || null;
};

const inspectPage = (headers, body, bytesRead, truncated) => {
    const contentType = String(headers["content-type"] ?? "");
    if (!/text\/html|application\/xhtml/i.test(contentType)) return null;
    return {
        title: readTitle(body),
        hasMetaDescription: /<meta[^>]+name=["']description["'][^>]*content=["'][^"']+["']/i.test(body)
            || /<meta[^>]+content=["'][^"']+["'][^>]*name=["']description["']/i.test(body),
        hasViewport: /<meta[^>]+name=["']viewport["']/i.test(body),
        hasLanguage: /<html[^>]+\blang=["'][^"']+["']/i.test(body),
        bytes: bytesRead,
        truncated
    };
};

// ---------------------------------------------------------------------------
// Judging the facts (pure functions, easy to test)
// ---------------------------------------------------------------------------

const SECURITY_HEADERS = [
    { name: "strict-transport-security", label: "Strict-Transport-Security", httpsOnly: true,
        penalty: 5, severity: "warning",
        fix: "Send Strict-Transport-Security so browsers always use HTTPS for this site." },
    { name: "content-security-policy", label: "Content-Security-Policy",
        penalty: 6, severity: "warning",
        fix: "Add a Content-Security-Policy header to limit where scripts and resources can load from." },
    { name: "x-content-type-options", label: "X-Content-Type-Options",
        penalty: 3, severity: "info",
        fix: "Send X-Content-Type-Options: nosniff." },
    { name: "x-frame-options", label: "X-Frame-Options",
        alsoSatisfiedBy: "frame-ancestors", penalty: 3, severity: "info",
        fix: "Send X-Frame-Options (or a CSP frame-ancestors rule) to prevent clickjacking." },
    { name: "referrer-policy", label: "Referrer-Policy",
        penalty: 2, severity: "info",
        fix: "Send a Referrer-Policy header such as strict-origin-when-cross-origin." },
    { name: "permissions-policy", label: "Permissions-Policy",
        penalty: 1, severity: "info",
        fix: "Send a Permissions-Policy header to disable browser features the site does not use." }
];

const gradeFor = (score) => {
    if (score >= 90) return "A";
    if (score >= 80) return "B";
    if (score >= 70) return "C";
    if (score >= 50) return "D";
    return "F";
};

const hasSecurityHeader = (header, headers) => {
    if (headers[header.name] !== undefined) return true;
    return Boolean(header.alsoSatisfiedBy
        && String(headers["content-security-policy"] ?? "").includes(header.alsoSatisfiedBy));
};

const cookieProblems = (headers, usesHttps) => {
    const raw = headers["set-cookie"];
    const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const names = [];
    for (const cookie of cookies) {
        const name = String(cookie).split("=")[0].trim().slice(0, 60);
        const missingHttpOnly = !/;\s*httponly/i.test(cookie);
        const missingSecure = usesHttps && !/;\s*secure/i.test(cookie);
        if (missingHttpOnly || missingSecure) names.push(name);
    }
    return names;
};

/**
 * Turn raw observations into issues, a 0-100 score, a letter grade and a
 * simple status. Never throws; missing facts are treated as "not applicable".
 */
const evaluate = (facts, now = Date.now()) => {
    const issues = [];
    let penalty = 0;
    const add = (code, severity, message, points = 0, fix) => {
        issues.push({ code, severity, message, ...(fix ? { fix } : {}) });
        penalty += points;
    };

    if (!facts.reachable) {
        const reason = facts.error ?? { code: "unreachable", message: "The site could not be reached." };
        add(`unreachable_${reason.code}`, "critical", reason.message, 100,
            "Check that the server is running and the domain's DNS points at it.");
        return { status: "down", score: 0, grade: "F", issues, securityHeaders: { present: [], missing: [] } };
    }

    let status = "up";
    const headers = facts.headers ?? {};

    if (facts.statusCode >= 500) {
        status = "down";
        add("server_error", "critical", `The home page returned a server error (HTTP ${facts.statusCode}).`, 50,
            "Check the application logs for the error behind this response.");
    } else if (facts.statusCode >= 400) {
        status = "degraded";
        add("client_error", "warning", `The home page returned HTTP ${facts.statusCode}.`, 15,
            "Make sure the home page URL returns a success status.");
    }

    if (facts.tooManyRedirects) {
        status = "degraded";
        add("redirect_loop", "critical", `The site redirected more than ${MAX_REDIRECTS} times.`, 20,
            "Look for a redirect loop between HTTP/HTTPS or www/non-www rules.");
    }
    if (facts.blockedRedirect) {
        add("redirect_blocked", "warning",
            "A redirect pointed at a private or invalid address, so it was not followed.", 5);
    }
    if ((facts.hops?.length ?? 0) > 2 && !facts.tooManyRedirects) {
        add("many_redirects", "info", `The home page needs ${facts.hops.length} redirects to load.`, 2,
            "Link directly to the final address to save visitors a round trip.");
    }

    const usesHttps = facts.finalUrl?.startsWith("https:");
    if (!usesHttps) {
        add("no_https", "critical", "The site is served over plain HTTP without encryption.", 25,
            "Install a TLS certificate (Let's Encrypt is free) and redirect all traffic to HTTPS.");
    } else if (facts.tls) {
        if (!facts.tls.authorized) {
            status = status === "down" ? status : "degraded";
            add("certificate_invalid", "critical",
                `The HTTPS certificate is not trusted (${facts.tls.authorizationError ?? "unknown reason"}).`, 30,
                "Install a valid certificate from a trusted authority that matches the domain name.");
        }
        const validTo = facts.tls.certificate?.validTo;
        if (validTo) {
            const daysRemaining = Math.floor((Date.parse(validTo) - now) / DAY_MS);
            if (daysRemaining < 0) {
                status = status === "down" ? status : "degraded";
                add("certificate_expired", "critical", "The HTTPS certificate has expired.", 30,
                    "Renew the certificate immediately.");
            } else if (daysRemaining < 7) {
                add("certificate_expiring_soon", "critical",
                    `The HTTPS certificate expires in ${daysRemaining} day(s).`, 25,
                    "Renew the certificate now and check that automatic renewal works.");
            } else if (daysRemaining < 30) {
                add("certificate_expiring", "warning",
                    `The HTTPS certificate expires in ${daysRemaining} days.`, 10,
                    "Renew the certificate soon, or set up automatic renewal.");
            }
        }
        if (facts.httpRedirectsToHttps === false) {
            add("http_not_redirected", "warning", "Plain HTTP requests are not redirected to HTTPS.", 8,
                "Redirect port 80 traffic to the HTTPS version of the site.");
        }
    }

    const securityHeaders = { present: [], missing: [] };
    for (const header of SECURITY_HEADERS) {
        if (header.httpsOnly && !usesHttps) continue;
        if (hasSecurityHeader(header, headers)) {
            securityHeaders.present.push(header.label);
        } else {
            securityHeaders.missing.push(header.label);
            add(`missing_${header.name}`, header.severity, `The ${header.label} header is missing.`,
                header.penalty, header.fix);
        }
    }

    if (headers["x-powered-by"]) {
        add("x_powered_by", "info", "The X-Powered-By header reveals the server technology.", 2,
            "Remove the X-Powered-By header (in Express: app.disable('x-powered-by') or use Helmet).");
    }
    if (/\d+\.\d+/.test(String(headers.server ?? ""))) {
        add("server_version", "info", "The Server header reveals a software version number.", 1,
            "Configure the server to hide its version.");
    }
    const badCookies = cookieProblems(headers, usesHttps);
    if (badCookies.length > 0) {
        add("cookie_flags", "warning",
            `Cookie(s) missing the HttpOnly or Secure flag: ${badCookies.slice(0, 5).join(", ")}.`, 4,
            "Set HttpOnly and Secure on cookies, and SameSite where appropriate.");
    }

    if (facts.responseTimeMs > 3000) {
        status = status === "down" ? status : "degraded";
        add("very_slow", "warning", `The server took ${Math.round(facts.responseTimeMs)} ms to start responding.`, 10,
            "Check server load, slow database queries and missing caching.");
    } else if (facts.responseTimeMs > 1500) {
        add("slow", "info", `The server took ${Math.round(facts.responseTimeMs)} ms to start responding.`, 5,
            "Aim for under 800 ms; look at caching and database performance.");
    }

    if (facts.page) {
        if (!facts.page.title) {
            add("missing_title", "warning", "The home page has no <title>.", 3, "Add a descriptive <title> element.");
        }
        if (!facts.page.hasMetaDescription) {
            add("missing_description", "info", "The home page has no meta description.", 3,
                "Add <meta name=\"description\" content=\"...\"> for search results.");
        }
        if (!facts.page.hasViewport) {
            add("missing_viewport", "info", "The home page has no viewport meta tag, so it may look wrong on phones.", 2,
                "Add <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">.");
        }
    }

    const score = Math.max(0, Math.min(100, 100 - penalty));
    return { status, score, grade: gradeFor(score), issues, securityHeaders };
};

// ---------------------------------------------------------------------------
// The checkup
// ---------------------------------------------------------------------------

// Tests may bypass the network guard to talk to a server on 127.0.0.1. This is a
// function argument only; no environment variable or request field reaches it.
const permissiveParse = (raw) => new URL(raw);

const runSiteCheck = async (rawUrl, {
    now = Date.now,
    fetchPage = fetchOnce,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    unsafeAllowPrivateNetwork = false
} = {}) => {
    const parse = unsafeAllowPrivateNetwork ? permissiveParse : parseTargetUrl;
    const lookup = unsafeAllowPrivateNetwork ? undefined : createGuardedLookup();
    const startedAt = now();
    const startUrl = parse(rawUrl);
    const request = (url, extra = {}) => fetchPage(url, { timeoutMs, lookup, ...extra });

    const hops = [];
    let current = startUrl;
    let response;
    let tooManyRedirects = false;
    let blockedRedirect = false;
    let failure = null;

    try {
        for (let attempt = 0; ; attempt += 1) {
            response = await request(current);
            const location = response.headers.location;
            if (!REDIRECT_STATUSES.has(response.statusCode) || !location) break;

            hops.push({ url: current.href, statusCode: response.statusCode });
            if (attempt >= MAX_REDIRECTS) {
                tooManyRedirects = true;
                break;
            }
            try {
                current = parse(new URL(location, current).href);
            } catch {
                blockedRedirect = true;
                break;
            }
        }
    } catch (error) {
        // A forbidden address on the very first request is a rejected input.
        // Anything else (DNS outage, refused, timeout) is a finding about the site.
        if (error?.code === "BLOCKED_ADDRESS") {
            if (hops.length === 0) throw error;
            blockedRedirect = true;
        } else {
            failure = describeNetworkError(error);
        }
    }

    if (failure || !response) {
        const evaluation = evaluate({ reachable: false, error: failure }, now());
        return {
            checkedUrl: startUrl.href,
            finalUrl: null,
            reachable: false,
            statusCode: null,
            responseTimeMs: null,
            redirects: hops,
            https: null,
            health: null,
            page: null,
            ...evaluation,
            durationMs: now() - startedAt,
            checkedAt: new Date(now()).toISOString()
        };
    }

    const finalUrl = current;
    const usesHttps = finalUrl.protocol === "https:";

    // Two optional extras run in parallel; neither can fail the whole checkup.
    const [redirectProbe, healthProbe] = await Promise.allSettled([
        (async () => {
            if (!usesHttps || (finalUrl.port && finalUrl.port !== "443")) return null;
            const plain = parse(`http://${finalUrl.hostname}/`);
            const probe = await request(plain, { maxBytes: 4096 });
            if (REDIRECT_STATUSES.has(probe.statusCode)) {
                return /^https:/i.test(String(probe.headers.location ?? ""));
            }
            return false;
        })(),
        (async () => {
            const healthUrl = parse(new URL("/health", finalUrl).href);
            const probe = await request(healthUrl, { maxBytes: 8192 });
            return probe.statusCode;
        })()
    ]);

    const httpRedirectsToHttps = redirectProbe.status === "fulfilled" ? redirectProbe.value : null;
    const healthStatus = healthProbe.status === "fulfilled" ? healthProbe.value : null;
    const page = response.statusCode < 400
        ? inspectPage(response.headers, response.body, response.bytesRead, response.truncated)
        : null;

    const facts = {
        reachable: true,
        statusCode: response.statusCode,
        responseTimeMs: response.firstByteMs,
        headers: response.headers,
        finalUrl: finalUrl.href,
        hops,
        tooManyRedirects,
        blockedRedirect,
        tls: response.tls,
        httpRedirectsToHttps,
        page
    };
    const evaluation = evaluate(facts, now());

    return {
        checkedUrl: startUrl.href,
        finalUrl: finalUrl.href,
        reachable: true,
        statusCode: response.statusCode,
        responseTimeMs: Math.round(response.firstByteMs),
        redirects: hops,
        https: usesHttps
            ? {
                enabled: true,
                trusted: response.tls?.authorized ?? false,
                protocol: response.tls?.protocol ?? null,
                certificate: response.tls?.certificate
                    ? {
                        ...response.tls.certificate,
                        daysRemaining: response.tls.certificate.validTo
                            ? Math.floor((Date.parse(response.tls.certificate.validTo) - now()) / DAY_MS)
                            : null
                    }
                    : null,
                httpRedirectsToHttps
            }
            : { enabled: false },
        health: { path: "/health", statusCode: healthStatus },
        page,
        ...evaluation,
        durationMs: now() - startedAt,
        checkedAt: new Date(now()).toISOString()
    };
};

module.exports = {
    runSiteCheck,
    evaluate,
    fetchOnce,
    describeNetworkError,
    inspectPage,
    gradeFor,
    MAX_REDIRECTS
};
