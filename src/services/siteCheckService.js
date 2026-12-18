// Rules for monitored websites: who may set a URL, who may run a checkup, how
// often, and how many at once. SQL lives in the repository; network work lives
// in siteChecker.
const AppError = require("../errors/Apperror");
const projectService = require("./projectService");
const siteRepository = require("../repositories/siteRepository");
const siteChecker = require("./siteChecker");
const { toSite, toCheck, hostnameOf, isVerified } = require("./siteMappers");
const { computeStats } = require("./siteStats");
const { parseWebhookUrl, sendWebhook } = require("./webhookNotifier");
const { buildAlertPayload } = require("./alertRules");
const { parseTargetUrl, resolvePublicAddresses } = require("../utils/ssrfGuard");

const COOLDOWN_MS = 15 * 1000;
const MAX_CONCURRENT_CHECKS = 5;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

// Per-process guards. They stop one project from stacking checks and stop the
// server from opening an unlimited number of outbound connections at once.
const runningProjects = new Set();

// Authorization is delegated to the project service so a site is reachable by
// exactly the people who can already see its project (owner or admin).
const getAuthorizedProject = (id, actor) => projectService.getProjectById(id, actor);

const setSiteUrl = async (id, rawUrl, actor, { resolve = resolvePublicAddresses } = {}) => {
    const project = await getAuthorizedProject(id, actor);
    const url = parseTargetUrl(rawUrl);
    // Fail early, with a clear message, on typos and on names that resolve to
    // private addresses. The checker repeats this at connection time.
    await resolve(url.hostname.replace(/^\[|\]$/g, ""));
    const site = await siteRepository.upsertSite(project.id, url.href, hostnameOf(url.href));
    return { project, site: toSite(site) };
};

const getSiteUrl = async (id, actor) => {
    const project = await getAuthorizedProject(id, actor);
    const site = await siteRepository.getSite(project.id);
    if (!site) throw new AppError("No website URL has been set for this project", 404);
    return toSite(site);
};

const runCheckup = async (id, actor, {
    now = Date.now,
    check = siteChecker.runSiteCheck
} = {}) => {
    const project = await getAuthorizedProject(id, actor);
    const site = await siteRepository.getSite(project.id);
    if (!site) throw new AppError("Set a website URL for this project before running a checkup", 409);

    if (runningProjects.has(project.id)) {
        throw new AppError("A checkup is already running for this project", 409);
    }
    if (runningProjects.size >= MAX_CONCURRENT_CHECKS) {
        throw new AppError("Too many checkups are running right now, please try again shortly", 429);
    }

    const latest = await siteRepository.getLatestCheck(project.id);
    if (latest) {
        const waitMs = COOLDOWN_MS - (now() - new Date(latest.checked_at).getTime());
        if (waitMs > 0) {
            throw new AppError(
                `Please wait ${Math.ceil(waitMs / 1000)} seconds before running another checkup`,
                429
            );
        }
    }

    runningProjects.add(project.id);
    try {
        const result = await check(site.url);
        const saved = await siteRepository.insertCheck(project.id, {
            url: site.url,
            status: result.status,
            score: result.score,
            statusCode: result.statusCode,
            responseTimeMs: result.responseTimeMs,
            result,
            trigger: "manual"
        });
        return { project, check: toCheck(saved) };
    } finally {
        runningProjects.delete(project.id);
    }
};

const parsePageNumber = (value, name, fallback, maximum) => {
    if (value === undefined) return fallback;
    if (typeof value !== "string" || !/^\d+$/.test(value)) {
        throw new AppError(`${name} must be a positive integer`, 400);
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new AppError(`${name} must be a positive integer`, 400);
    }
    if (maximum !== undefined && parsed > maximum) {
        throw new AppError(`${name} must be at most ${maximum}`, 400);
    }
    return parsed;
};

const listCheckups = async (id, rawQuery = {}, actor) => {
    const project = await getAuthorizedProject(id, actor);
    const page = parsePageNumber(rawQuery.page, "page", 1);
    const limit = parsePageNumber(rawQuery.limit, "limit", DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
    const offset = (page - 1) * limit;
    if (!Number.isSafeInteger(offset)) throw new AppError("page is too large", 400);

    const { total, checks } = await siteRepository.listChecks(project.id, { limit, offset });
    return {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        checks: checks.map(toCheck)
    };
};

const getLatestCheckup = async (id, actor) => {
    const project = await getAuthorizedProject(id, actor);
    const latest = await siteRepository.getLatestCheck(project.id);
    if (!latest) throw new AppError("No checkup has been run for this project yet", 404);
    return toCheck(latest);
};

const ALLOWED_INTERVALS = new Set([5, 10, 15, 30, 60, 360, 1440]);
const MAX_MONITORED_PER_USER = 10;
const TEST_ALERT_COOLDOWN_MS = 10 * 1000;
const lastTestAlert = new Map();

const hasOwn = (object, key) => object !== null && typeof object === "object"
    && Object.prototype.hasOwnProperty.call(object, key);

/**
 * Change how often a site is checked automatically and where alerts go. Fields
 * that are left out stay as they are; null (or an empty webhook) turns one off.
 */
const setMonitoring = async (id, body, actor, { resolve = resolvePublicAddresses } = {}) => {
    const project = await getAuthorizedProject(id, actor);
    const site = await siteRepository.getSite(project.id);
    if (!site) throw new AppError("Set a website URL for this project before turning on monitoring", 409);

    let intervalMinutes = site.check_interval_minutes ?? null;
    if (hasOwn(body, "intervalMinutes")) {
        const requested = body.intervalMinutes;
        if (requested !== null && !(Number.isInteger(requested) && ALLOWED_INTERVALS.has(requested))) {
            throw new AppError("intervalMinutes must be null or one of 5, 10, 15, 30, 60, 360, 1440", 400);
        }
        intervalMinutes = requested;
    }

    let webhookUrl = site.webhook_url ?? null;
    if (hasOwn(body, "webhookUrl")) {
        const requested = body.webhookUrl;
        if (requested === null || requested === "") {
            webhookUrl = null;
        } else {
            if (typeof requested !== "string") throw new AppError("webhookUrl must be a string or null", 400);
            const parsed = parseWebhookUrl(requested);
            await resolve(parsed.hostname.replace(/^\[|\]$/g, ""));
            // Keep the path and query: alert addresses usually carry their secret there.
            webhookUrl = parsed.href;
        }
    }

    // Repeated automatic requests to a website are only allowed for its owner.
    if (intervalMinutes !== null && !isVerified(site)) {
        throw new AppError("Verify that you own this website before turning on scheduled checks", 403);
    }

    // Automatic checks cost outbound traffic, so each person gets a fair share.
    const enabling = intervalMinutes !== null && site.check_interval_minutes == null;
    if (enabling && actor.role !== "admin") {
        const used = await siteRepository.countMonitoredByOwner(actor.userId);
        if (used >= MAX_MONITORED_PER_USER) {
            throw new AppError(`You can monitor up to ${MAX_MONITORED_PER_USER} sites automatically`, 409);
        }
    }

    const updated = await siteRepository.updateMonitoring(project.id, { intervalMinutes, webhookUrl });
    return toSite(updated);
};

const sendTestAlert = async (id, actor, {
    notify = sendWebhook,
    now = Date.now
} = {}) => {
    const project = await getAuthorizedProject(id, actor);
    const site = await siteRepository.getSite(project.id);
    if (!site?.webhook_url) throw new AppError("Add a webhook address before sending a test alert", 409);

    const last = lastTestAlert.get(project.id) ?? 0;
    if (now() - last < TEST_ALERT_COOLDOWN_MS) {
        throw new AppError("Please wait a few seconds before sending another test alert", 429);
    }
    lastTestAlert.set(project.id, now());

    try {
        const delivery = await notify(site.webhook_url, buildAlertPayload(
            "test", { name: project.name, url: site.url }, { status: null, score: null }, now()));
        return { delivered: delivery.delivered, statusCode: delivery.statusCode };
    } catch (error) {
        if (error instanceof AppError) throw error;
        // The reason can include a hostname the user typed; keep the message generic.
        return { delivered: false, statusCode: null };
    }
};

const getStats = async (id, actor, { now = Date.now } = {}) => {
    const project = await getAuthorizedProject(id, actor);
    const series = await siteRepository.listStatusSeries(project.id, 30);
    return computeStats(series, now());
};

const OVERVIEW_LIMIT = 200;

// Administrators see every project; everyone else sees only their own, decided
// in SQL so another user's rows never leave the database.
const getOverview = async (actor) => {
    const rows = await siteRepository.listOverview({
        ownerId: actor.role === "admin" ? undefined : actor.userId,
        limit: OVERVIEW_LIMIT
    });
    return {
        sites: rows.map(row => ({
            projectId: row.id,
            name: row.name,
            environment: row.environment,
            url: row.url ?? null,
            intervalMinutes: row.check_interval_minutes ?? null,
            latestCheck: row.check_id === null || row.check_id === undefined
                ? null
                : {
                    id: Number(row.check_id),
                    status: row.status,
                    score: row.score,
                    statusCode: row.status_code,
                    responseTimeMs: row.response_time_ms,
                    checkedAt: row.checked_at
                }
        }))
    };
};

module.exports = {
    setMonitoring,
    sendTestAlert,
    getStats,
    getOverview,
    setSiteUrl,
    getSiteUrl,
    runCheckup,
    listCheckups,
    getLatestCheckup,
    COOLDOWN_MS,
    MAX_CONCURRENT_CHECKS
};
