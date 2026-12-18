// Proves that a person controls the website they added, and publishes an
// optional public status page for verified sites.
//
// Ownership can be shown two ways (either is enough):
//   1. a file at /.well-known/devpulse-verification.txt containing the token
//   2. a DNS TXT record on _devpulse.<host> with the value devpulse-verification=<token>
// The token is random per project, so someone cannot verify a site just by
// knowing its address.
const crypto = require("node:crypto");
const dns = require("node:dns").promises;
const AppError = require("../errors/Apperror");
const projectService = require("./projectService");
const siteRepository = require("../repositories/siteRepository");
const siteChecker = require("./siteChecker");
const { createGuardedLookup } = require("../utils/ssrfGuard");
const { toSite, hostnameOf, isVerified } = require("./siteMappers");
const { computeStats } = require("./siteStats");

const FILE_PATH = "/.well-known/devpulse-verification.txt";
const DNS_PREFIX = "_devpulse.";
const DNS_VALUE_PREFIX = "devpulse-verification=";
const VERIFY_COOLDOWN_MS = 10 * 1000;
const SLUG_PATTERN = /^[A-Za-z0-9_-]{12}$/;

const lastAttempt = new Map();

const newToken = () => crypto.randomBytes(18).toString("hex");
const newSlug = () => crypto.randomBytes(9).toString("base64url");

const getAuthorizedProject = (id, actor) => projectService.getProjectById(id, actor);

const requireSite = async (projectId) => {
    const site = await siteRepository.getSite(projectId);
    if (!site) throw new AppError("Set a website URL for this project first", 409);
    return site;
};

const instructions = (site) => {
    const host = hostnameOf(site.url);
    const token = site.verification_token;
    return {
        verified: isVerified(site),
        host,
        token,
        file: { url: `${new URL(site.url).origin}${FILE_PATH}`, content: token },
        dns: { name: `${DNS_PREFIX}${host}`, type: "TXT", value: `${DNS_VALUE_PREFIX}${token}` }
    };
};

const getVerification = async (id, actor) => {
    const project = await getAuthorizedProject(id, actor);
    let site = await requireSite(project.id);
    if (!site.verification_token) site = await siteRepository.ensureVerificationToken(project.id, newToken());
    return instructions(site);
};

// Real network lookups, replaceable in tests. The file request uses the same
// guarded connection as checkups, does not follow redirects, and reads 2 KB at most.
const defaultFetchFile = async (url) => {
    const response = await siteChecker.fetchOnce(new URL(url), {
        timeoutMs: 8000, maxBytes: 2048, lookup: createGuardedLookup()
    });
    return { statusCode: response.statusCode, body: response.body };
};
const defaultResolveTxt = (name) => dns.resolveTxt(name);

const verifyOwnership = async (id, actor, {
    fetchFile = defaultFetchFile,
    resolveTxt = defaultResolveTxt,
    now = Date.now
} = {}) => {
    const project = await getAuthorizedProject(id, actor);
    let site = await requireSite(project.id);
    if (isVerified(site)) return instructions(site);
    if (!site.verification_token) site = await siteRepository.ensureVerificationToken(project.id, newToken());

    const wait = VERIFY_COOLDOWN_MS - (now() - (lastAttempt.get(project.id) ?? 0));
    if (wait > 0) throw new AppError(`Please wait ${Math.ceil(wait / 1000)} seconds before trying again`, 429);
    lastAttempt.set(project.id, now());

    const details = instructions(site);
    let method = null;

    try {
        const file = await fetchFile(details.file.url);
        if (file.statusCode === 200 && String(file.body).trim() === details.token) method = "file";
    } catch { /* fall through to DNS */ }

    if (!method) {
        try {
            const records = await resolveTxt(details.dns.name);
            const values = records.map(parts => (Array.isArray(parts) ? parts.join("") : String(parts)).trim());
            if (values.includes(details.dns.value)) method = "dns";
        } catch { /* no record */ }
    }

    // One message for every failure: it never reveals what the site served.
    if (!method) {
        throw new AppError("Could not find the token in the file or the DNS record yet. DNS changes can take a few minutes.", 422);
    }
    const saved = await siteRepository.markVerified(project.id, details.host, details.token);
    if (!saved) throw new AppError("The site changed while verifying. Please try again.", 409);
    return { ...instructions(saved), method };
};

const setStatusPage = async (id, body, actor) => {
    const project = await getAuthorizedProject(id, actor);
    const site = await requireSite(project.id);
    if (typeof body?.enabled !== "boolean") throw new AppError("enabled must be true or false", 400);
    if (!isVerified(site)) throw new AppError("Verify that you own this website before publishing a status page", 403);
    const saved = await siteRepository.setStatusPage(project.id, body.enabled, newSlug());
    if (!saved) throw new AppError("Verify that you own this website before publishing a status page", 403);
    return toSite(saved);
};

/** Public and unauthenticated: returns the least that is useful, and never an internal detail. */
const getPublicStatus = async (slug, { now = Date.now } = {}) => {
    const notFound = () => new AppError("Status page not found", 404);
    if (typeof slug !== "string" || !SLUG_PATTERN.test(slug)) throw notFound();
    const page = await siteRepository.findPublicBySlug(slug);
    if (!page) throw notFound();

    const rows = await siteRepository.listStatusSeries(page.project_id, 30);
    const stats = computeStats(rows, now());
    const newest = rows[rows.length - 1];
    return {
        name: page.name,
        host: hostnameOf(page.url),
        status: newest ? newest.status : "unknown",
        checkedAt: newest ? newest.checked_at : null,
        uptime: stats.uptime,
        incidents: stats.incidents.map(({ startedAt, resolvedAt, durationMs, ongoing }) => ({ startedAt, resolvedAt, durationMs, ongoing })),
        generatedAt: new Date(now()).toISOString()
    };
};

module.exports = { getVerification, verifyOwnership, setStatusPage, getPublicStatus, FILE_PATH, SLUG_PATTERN };
