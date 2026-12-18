// Everything the SDK sends is untrusted input: a stolen key, a buggy SDK version
// or a hand-written request can send anything. This module turns a request body
// into a small, bounded, well-typed set of records and silently drops the rest.
const crypto = require("node:crypto");
const AppError = require("../errors/Apperror");

const MAX_EVENTS = 100;
const MAX_ROUTE_ROWS = 5;
const MAX_FUTURE_MS = 5 * 60 * 1000;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value, max) => typeof value === "string" ? value.slice(0, max) : null;
const finite = (value, { min = 0, max = 1e12 } = {}) =>
    typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : null;
const rounded = (value, places = 2) => value === null ? null : Math.round(value * 10 ** places) / 10 ** places;

// Events carry the time they happened. Clamp it so a wrong clock cannot place
// data in the far future or far past.
const readTime = (value, now) => {
    const parsed = typeof value === "string" || typeof value === "number" ? new Date(value).getTime() : NaN;
    if (!Number.isFinite(parsed) || parsed > now + MAX_FUTURE_MS || parsed < now - MAX_AGE_MS) return new Date(now);
    return new Date(parsed);
};

const sanitizeMetrics = (event, now) => {
    const memory = isPlainObject(event.memory) ? event.memory : {};
    const requests = isPlainObject(event.requests) ? event.requests : {};
    const routes = Array.isArray(requests.slowestRoutes) ? requests.slowestRoutes : [];

    return {
        recordedAt: readTime(event.at, now),
        values: {
            uptimeSeconds: rounded(finite(event.uptimeSeconds, { max: 1e9 }), 0),
            nodeVersion: text(event.nodeVersion, 20),
            memory: {
                rssMb: rounded(finite(memory.rssMb, { max: 1e6 })),
                heapUsedMb: rounded(finite(memory.heapUsedMb, { max: 1e6 })),
                heapTotalMb: rounded(finite(memory.heapTotalMb, { max: 1e6 }))
            },
            cpuPercent: rounded(finite(event.cpuPercent, { max: 10000 })),
            eventLoopLagMs: rounded(finite(event.eventLoopLagMs, { max: 1e6 })),
            requests: {
                count: finite(requests.count, { max: 1e9 }) ?? 0,
                errors: finite(requests.errors, { max: 1e9 }) ?? 0,
                avgMs: rounded(finite(requests.avgMs, { max: 1e7 })),
                p95Ms: rounded(finite(requests.p95Ms, { max: 1e7 })),
                slowestRoutes: routes.slice(0, MAX_ROUTE_ROWS).filter(isPlainObject).map(route => ({
                    route: text(route.route, 200) ?? "unknown",
                    count: finite(route.count, { max: 1e9 }) ?? 0,
                    avgMs: rounded(finite(route.avgMs, { max: 1e7 }))
                }))
            }
        }
    };
};

// Numbers in messages (ids, ports, counts) would make every occurrence of the
// same bug look different, so they are masked before fingerprinting.
const fingerprintOf = (name, message, stack) => {
    const firstFrame = (stack || "").split("\n").find(line => /^\s*at\s/.test(line)) ?? "";
    const normalized = `${name}|${message.replace(/\d+/g, "#")}|${firstFrame.replace(/:\d+:\d+\)?$/, "")}`;
    return crypto.createHash("sha1").update(normalized).digest("hex");
};

const sanitizeError = (event, now) => {
    const message = text(event.message, 1000);
    if (!message) return null;
    const name = text(event.name, 120) || "Error";
    const stack = text(event.stack, 4000);
    return {
        fingerprint: fingerprintOf(name, message, stack),
        name,
        message,
        stack,
        route: text(event.route, 200),
        seenAt: readTime(event.at, now)
    };
};

/** Returns { metrics, errors, rejected } or throws a 400 for an unusable body. */
const sanitizeIngestBody = (body, now = Date.now()) => {
    if (!isPlainObject(body) || !Array.isArray(body.events)) {
        throw new AppError("Request body must be { events: [...] }", 400);
    }
    if (body.events.length > MAX_EVENTS) {
        throw new AppError(`Send at most ${MAX_EVENTS} events per request`, 400);
    }

    const metrics = [];
    const errors = [];
    let rejected = 0;
    for (const event of body.events) {
        if (!isPlainObject(event)) { rejected += 1; continue; }
        if (event.type === "metrics") metrics.push(sanitizeMetrics(event, now));
        else if (event.type === "error") {
            const error = sanitizeError(event, now);
            if (error) errors.push(error); else rejected += 1;
        } else rejected += 1;
    }
    return { metrics, errors, rejected };
};

module.exports = { sanitizeIngestBody, fingerprintOf, MAX_EVENTS };
