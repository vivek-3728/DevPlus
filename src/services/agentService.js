// API keys for the SDK, receiving what it sends, and showing it back to the owner.
const crypto = require("node:crypto");
const AppError = require("../errors/Apperror");
const projectService = require("./projectService");
const agentRepository = require("../repositories/agentRepository");
const { sanitizeIngestBody } = require("./ingestSanitizer");

const KEY_PREFIX = "dp_live_";
const MAX_ACTIVE_KEYS = 5;
// The SDK reports about once a minute, so five quiet minutes means it is gone.
const CONNECTED_WITHIN_MS = 5 * 60 * 1000;
const SERIES_POINTS = 60;
const ERROR_LIST_SIZE = 20;
const PRUNE_PROBABILITY = 0.1;

const hashKey = (key) => crypto.createHash("sha256").update(key).digest("hex");
const generateKey = () => `${KEY_PREFIX}${crypto.randomBytes(24).toString("base64url")}`;

const toKey = (row) => row && ({
    id: Number(row.id),
    name: row.name,
    prefix: row.key_prefix,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? null,
    revokedAt: row.revoked_at ?? null
});

const parseId = (value, label) => {
    if (typeof value !== "string" || !/^\d{1,15}$/.test(value) || Number(value) <= 0) {
        throw new AppError(`${label} must be a positive integer`, 400);
    }
    return Number(value);
};

const getAuthorizedProject = (id, actor) => projectService.getProjectById(id, actor);

const createKey = async (id, body, actor) => {
    const project = await getAuthorizedProject(id, actor);
    const rawName = body?.name === undefined ? "Default" : body.name;
    if (typeof rawName !== "string" || !rawName.trim() || rawName.trim().length > 60) {
        throw new AppError("Name must be 1 to 60 characters", 400);
    }
    if (await agentRepository.countActiveKeys(project.id) >= MAX_ACTIVE_KEYS) {
        throw new AppError(`A project can have up to ${MAX_ACTIVE_KEYS} active keys. Revoke one first.`, 409);
    }

    const key = generateKey();
    const row = await agentRepository.createKey(project.id, {
        name: rawName.trim(),
        keyHash: hashKey(key),
        keyPrefix: key.slice(0, KEY_PREFIX.length + 4)
    });
    // The full key leaves the server exactly once, in this response.
    return { key, record: toKey(row) };
};

const listKeys = async (id, actor) => {
    const project = await getAuthorizedProject(id, actor);
    return (await agentRepository.listKeys(project.id)).map(toKey);
};

const revokeKey = async (id, keyId, actor) => {
    const project = await getAuthorizedProject(id, actor);
    const row = await agentRepository.revokeKey(project.id, parseId(keyId, "Key ID"));
    if (!row) throw new AppError("Key not found or already revoked", 404);
    return toKey(row);
};

/** Returns who a key belongs to, or null. Never reveals why a key was refused. */
const authenticateKey = async (rawKey) => {
    if (typeof rawKey !== "string" || !rawKey.startsWith(KEY_PREFIX) || rawKey.length > 100) return null;
    const found = await agentRepository.findActiveKey(hashKey(rawKey));
    if (!found) return null;
    agentRepository.touchKey(found.id).catch(() => { /* last-used time is a convenience */ });
    return {
        keyId: Number(found.id),
        projectId: found.project_id,
        ownerId: found.owner_id
    };
};

const ingest = async (identity, body, { now = Date.now, random = Math.random } = {}) => {
    const { metrics, errors, rejected } = sanitizeIngestBody(body, now());
    if (metrics.length > 0) await agentRepository.insertMetrics(identity.projectId, metrics);
    for (const error of errors) await agentRepository.upsertError(identity.projectId, error);
    if ((metrics.length > 0 || errors.length > 0) && random() < PRUNE_PROBABILITY) {
        await agentRepository.pruneAgentData(identity.projectId);
    }
    return { accepted: metrics.length + errors.length, rejected, metrics: metrics.length, errors: errors.length };
};

const getAgent = async (id, actor, { now = Date.now } = {}) => {
    const project = await getAuthorizedProject(id, actor);
    const [recent, errors, keys] = await Promise.all([
        agentRepository.listRecentMetrics(project.id, SERIES_POINTS),
        agentRepository.listErrors(project.id, ERROR_LIST_SIZE),
        agentRepository.listKeys(project.id)
    ]);

    const newest = recent[0];
    const lastSeenAt = newest ? new Date(newest.recorded_at) : null;
    const series = [...recent].reverse().map(row => ({
        at: row.recorded_at,
        rssMb: row.data?.memory?.rssMb ?? null,
        heapUsedMb: row.data?.memory?.heapUsedMb ?? null,
        p95Ms: row.data?.requests?.p95Ms ?? null,
        eventLoopLagMs: row.data?.eventLoopLagMs ?? null,
        requests: row.data?.requests?.count ?? 0
    }));

    return {
        connected: lastSeenAt !== null && now() - lastSeenAt.getTime() <= CONNECTED_WITHIN_MS,
        lastSeenAt,
        latest: newest ? newest.data : null,
        series,
        keys: keys.map(toKey),
        errors: errors.map(row => ({
            id: Number(row.id),
            name: row.name,
            message: row.message,
            stack: row.stack,
            route: row.route,
            occurrences: row.occurrences,
            firstSeenAt: row.first_seen_at,
            lastSeenAt: row.last_seen_at
        }))
    };
};

const deleteError = async (id, errorId, actor) => {
    const project = await getAuthorizedProject(id, actor);
    const removed = await agentRepository.deleteError(project.id, parseId(errorId, "Error ID"));
    if (!removed) throw new AppError("Error not found", 404);
};

module.exports = {
    createKey, listKeys, revokeKey, authenticateKey, ingest, getAgent, deleteError,
    hashKey, generateKey, KEY_PREFIX, MAX_ACTIVE_KEYS
};
