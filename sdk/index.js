"use strict";
// DevPulse SDK: reports a Node.js app's health and errors to a DevPulse server.
//
// Design rules:
//  1. It must never break the host app. Every public function swallows its own
//     failures, network calls have a timeout, and timers do not keep the process alive.
//  2. It sends the least it can. Request metrics are aggregated locally and only
//     route patterns ("GET /users/:id") are reported, never URLs, query strings,
//     headers or bodies. Use `beforeSend` to edit or drop an error before it leaves.
//  3. No dependencies.

const { monitorEventLoopDelay } = require("node:perf_hooks");

const VERSION = "1.0.0";
const MB = 1024 * 1024;
const MAX_SAMPLES = 2000;
const MAX_ROUTES = 200;
const MAX_QUEUED_ERRORS = 50;
const BATCH_SIZE = 20;
const MAX_BATCH_BYTES = 80 * 1024;
const REQUEST_TIMEOUT_MS = 5000;

const round = (value, places = 2) => Math.round(value * 10 ** places) / 10 ** places;
const cut = (value, max) => typeof value === "string" ? value.slice(0, max) : undefined;

const createClient = (options = {}) => {
    const {
        apiKey,
        endpoint,
        flushIntervalMs = 60000,
        beforeSend,
        enabled = true,
        fetch: fetchImpl = globalThis.fetch,
        now = Date.now
    } = options;

    if (typeof apiKey !== "string" || !apiKey) throw new Error("devpulse: apiKey is required");
    if (typeof endpoint !== "string" || !/^https?:\/\//i.test(endpoint)) {
        throw new Error("devpulse: endpoint must be the address of your DevPulse server, such as https://devpulse.example.com");
    }
    if (typeof fetchImpl !== "function") throw new Error("devpulse: this Node.js version has no fetch; use Node 18 or newer");

    const ingestUrl = `${endpoint.replace(/\/+$/, "")}/api/ingest`;
    const interval = Math.max(10000, Number(flushIntervalMs) || 60000);

    let queuedErrors = [];
    let timer = null;
    let closed = false;
    let flushing = null;

    // ---- request statistics for the current interval -----------------------
    let stats = { count: 0, errors: 0, totalMs: 0, samples: [], seen: 0, routes: new Map() };
    const resetStats = () => { stats = { count: 0, errors: 0, totalMs: 0, samples: [], seen: 0, routes: new Map() }; };

    const recordRequest = (route, statusCode, durationMs) => {
        stats.count += 1;
        if (statusCode >= 500) stats.errors += 1;
        stats.totalMs += durationMs;

        // Reservoir sampling keeps memory fixed however much traffic there is.
        stats.seen += 1;
        if (stats.samples.length < MAX_SAMPLES) stats.samples.push(durationMs);
        else {
            const slot = Math.floor(Math.random() * stats.seen);
            if (slot < MAX_SAMPLES) stats.samples[slot] = durationMs;
        }

        const key = stats.routes.has(route) || stats.routes.size < MAX_ROUTES ? route : "(other)";
        const entry = stats.routes.get(key) || { count: 0, totalMs: 0 };
        entry.count += 1;
        entry.totalMs += durationMs;
        stats.routes.set(key, entry);
    };

    // ---- process health -----------------------------------------------------
    const loop = monitorEventLoopDelay({ resolution: 20 });
    loop.enable();
    let lastCpu = process.cpuUsage();
    let lastCpuAt = process.hrtime.bigint();

    const buildMetricsEvent = () => {
        const memory = process.memoryUsage();
        const cpu = process.cpuUsage();
        const at = process.hrtime.bigint();
        const elapsedMicros = Number(at - lastCpuAt) / 1000;
        const usedMicros = (cpu.user - lastCpu.user) + (cpu.system - lastCpu.system);
        lastCpu = cpu;
        lastCpuAt = at;

        const sorted = [...stats.samples].sort((a, b) => a - b);
        const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] : null;
        const slowest = [...stats.routes.entries()]
            .map(([route, entry]) => ({ route, count: entry.count, avgMs: round(entry.totalMs / entry.count) }))
            .sort((a, b) => b.avgMs - a.avgMs)
            .slice(0, 5);

        const event = {
            type: "metrics",
            at: new Date(now()).toISOString(),
            uptimeSeconds: Math.round(process.uptime()),
            nodeVersion: process.version,
            memory: {
                rssMb: round(memory.rss / MB),
                heapUsedMb: round(memory.heapUsed / MB),
                heapTotalMb: round(memory.heapTotal / MB)
            },
            cpuPercent: elapsedMicros > 0 ? round((usedMicros / elapsedMicros) * 100) : 0,
            eventLoopLagMs: round(loop.percentile(99) / 1e6),
            requests: {
                count: stats.count,
                errors: stats.errors,
                avgMs: stats.count ? round(stats.totalMs / stats.count) : null,
                p95Ms: p95 === null ? null : round(p95),
                slowestRoutes: slowest
            }
        };
        loop.reset();
        resetStats();
        return event;
    };

    // ---- errors -------------------------------------------------------------
    const captureException = (error, context = {}) => {
        try {
            if (closed || !enabled) return;
            const isError = error instanceof Error;
            let event = {
                type: "error",
                at: new Date(now()).toISOString(),
                name: cut(isError ? error.name : "NonError", 120),
                message: cut(isError ? error.message : String(error), 1000),
                stack: isError ? cut(error.stack, 4000) : undefined,
                route: cut(context.route, 200)
            };
            if (typeof beforeSend === "function") {
                event = beforeSend(event);
                if (!event) return; // the app chose to drop this error
            }
            queuedErrors.push(event);
            if (queuedErrors.length > MAX_QUEUED_ERRORS) queuedErrors.shift();
        } catch {
            /* reporting must never throw into the app */
        }
    };

    // ---- sending --------------------------------------------------------------
    const post = async (events) => {
        const controller = new AbortController();
        const abort = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
            const response = await fetchImpl(ingestUrl, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${apiKey}`,
                    "User-Agent": `devpulse-sdk/${VERSION}`
                },
                body: JSON.stringify({ events }),
                signal: controller.signal
            });
            return response.ok;
        } finally {
            clearTimeout(abort);
        }
    };

    const batches = (events) => {
        const result = [];
        let current = [];
        let bytes = 0;
        for (const event of events) {
            const size = JSON.stringify(event).length;
            if (current.length >= BATCH_SIZE || (bytes + size > MAX_BATCH_BYTES && current.length > 0)) {
                result.push(current);
                current = [];
                bytes = 0;
            }
            current.push(event);
            bytes += size;
        }
        if (current.length) result.push(current);
        return result;
    };

    const flush = () => {
        if (flushing) return flushing;
        flushing = (async () => {
            if (!enabled) return { sent: 0 };
            const errors = queuedErrors;
            queuedErrors = [];
            let sent = 0;
            const failed = [];
            try {
                const events = [buildMetricsEvent(), ...errors];
                for (const batch of batches(events)) {
                    let ok = false;
                    try { ok = await post(batch); } catch { ok = false; }
                    if (ok) sent += batch.length;
                    else failed.push(...batch.filter(event => event.type === "error"));
                }
            } catch {
                failed.push(...errors);
            }
            // Errors are worth keeping for the next try; metrics are just dropped.
            queuedErrors = [...failed, ...queuedErrors].slice(-MAX_QUEUED_ERRORS);
            return { sent };
        })().finally(() => { flushing = null; });
        return flushing;
    };

    // ---- Express ----------------------------------------------------------------
    const routeLabel = (req) => {
        const pattern = req.route && typeof req.route.path === "string"
            ? `${req.baseUrl || ""}${req.route.path}`
            : "(unmatched)";
        return `${req.method} ${pattern}`;
    };

    const expressMiddleware = () => (req, res, next) => {
        try {
            const startedAt = process.hrtime.bigint();
            let recorded = false;
            const record = () => {
                if (recorded) return;
                recorded = true;
                try {
                    recordRequest(routeLabel(req), res.statusCode, Number(process.hrtime.bigint() - startedAt) / 1e6);
                } catch { /* ignore */ }
            };
            res.once("finish", record);
            res.once("close", record);
        } catch { /* ignore */ }
        next();
    };

    // Four parameters are required: that is how Express recognizes error handlers.
    const expressErrorHandler = () => (error, req, res, next) => {
        captureException(error, { route: routeLabel(req) });
        next(error);
    };

    const start = () => {
        if (timer || closed || !enabled) return;
        timer = setInterval(() => { flush(); }, interval);
        timer.unref();
    };

    const close = async () => {
        if (closed) return;
        try { await flush(); } catch { /* ignore */ }
        closed = true;
        if (timer) clearInterval(timer);
        timer = null;
        loop.disable();
    };

    start();
    return { captureException, expressMiddleware, expressErrorHandler, flush, close, version: VERSION };
};

// ---- convenient singleton ---------------------------------------------------
let current = null;
const noop = async () => ({ sent: 0 });

module.exports = {
    createClient,
    init(options) {
        if (current) current.close();
        current = createClient(options);
        return current;
    },
    captureException: (error, context) => current?.captureException(error, context),
    expressMiddleware: () => current ? current.expressMiddleware() : (req, res, next) => next(),
    expressErrorHandler: () => current ? current.expressErrorHandler() : (error, req, res, next) => next(error),
    flush: () => current ? current.flush() : noop(),
    close: () => current ? current.close() : noop(),
    version: VERSION
};
