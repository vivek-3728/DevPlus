const cors = require("cors");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");
const AppError = require("../errors/Apperror");

const createHelmetMiddleware = ({ production = true } = {}) => {
    // Helmet's maintained defaults add common browser security headers. The
    // headers protect API responses and do not prevent an allowed React origin
    // from making normal CORS fetch requests.
    //
    // The default policy also tells browsers to upgrade http:// subresources to
    // https://. That is right for a deployed site but breaks the bundled web page
    // when it is opened over plain http://localhost, so it is skipped outside
    // production. Every other protection stays on in all environments.
    return helmet({
        contentSecurityPolicy: {
            directives: production ? undefined : { upgradeInsecureRequests: null }
        }
    });
};

const createCorsMiddleware = (allowedOrigins) => {
    const allowed = new Set(allowedOrigins);
    return cors({
        // Browser code can show this ID in support messages and correlate it
        // with server logs without exposing any secret response headers.
        exposedHeaders: ["X-Request-ID"],
        origin(origin, callback) {
            // Browsers send Origin. Command-line tools, mobile apps, health
            // checks and server-to-server requests commonly do not.
            // A denied origin receives no CORS headers but continues to the
            // general limiter. A separate middleware returns its safe 403
            // after the request has consumed rate-limit capacity.
            return callback(null, !origin || allowed.has(origin));
        }
    });
};

// A page served by DevPulse itself (the bundled web app) sends an Origin that
// names this very server. That is not a cross-site request, so it needs no
// entry in the allow-list. Another website cannot imitate this: its Origin
// names its own host, which will not equal the Host the request arrived at.
const isSameOrigin = (origin, host) => {
    if (!origin || !host) return false;
    try {
        return new URL(origin).host === host;
    } catch {
        return false;
    }
};

const createCorsRejectionMiddleware = (allowedOrigins) => {
    const allowed = new Set(allowedOrigins);
    return (req, res, next) => {
        const origin = req.headers.origin;
        if (origin && !allowed.has(origin) && !isSameOrigin(origin, req.headers.host)) {
            return next(new AppError("Origin not allowed by CORS", 403));
        }
        next();
    };
};

const createLimiter = ({ windowMs, max }, message) => rateLimit({
    windowMs,
    limit: max,
    // Modern RateLimit headers let clients learn the active policy without
    // also sending the older X-RateLimit-* header family.
    standardHeaders: "draft-7",
    legacyHeaders: false,
    // CORS preflight requests describe a future request and should not consume
    // the caller's application quota.
    // Infrastructure probes must not make the application appear unhealthy
    // merely because a monitoring system checks them frequently.
    skip: req => req.method === "OPTIONS"
        || req.path === "/health"
        || req.path === "/ready"
        || req.path.startsWith("/api/ingest"),
    handler: (req, res) => res.status(429).json({ error: message })
});

const createGeneralRateLimiter = (policy) => createLimiter(
    policy,
    "Too many requests, please try again later"
);

const createAuthRateLimiter = (policy) => createLimiter(
    policy,
    "Too many authentication attempts, please try again later"
);

// The SDK reports on a timer from a server, so it needs its own, higher limits.
// The general per-address limiter skips /api/ingest (see createLimiter).
const createIngestIpLimiter = () => rateLimit({
    windowMs: 60 * 1000,
    limit: 600,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    handler: (req, res) => res.status(429).json({ error: "Too many requests, please slow down" })
});

const createIngestKeyLimiter = () => rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    // Keyed by the verified key, not the address, so one noisy app cannot use up
    // another project's allowance.
    keyGenerator: (req) => `key:${req.ingest.keyId}`,
    handler: (req, res) => res.status(429).json({ error: "This key is sending too fast, retry in a minute" })
});

module.exports = {
    createIngestIpLimiter,
    createIngestKeyLimiter,
    isSameOrigin,
    createHelmetMiddleware,
    createCorsMiddleware,
    createCorsRejectionMiddleware,
    createGeneralRateLimiter,
    createAuthRateLimiter
};
