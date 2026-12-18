// SQL for API keys and the data the SDK sends.
const pool = require("../config/db");

const KEEP_METRICS_DAYS = 3;
const KEEP_METRICS_MAX_ROWS = 5000;
const KEEP_ERROR_DAYS = 30;
const KEEP_ERROR_MAX_GROUPS = 500;

const KEY_COLUMNS = "id, project_id, name, key_prefix, created_at, last_used_at, revoked_at";

const createKey = async (projectId, { name, keyHash, keyPrefix }) => {
    const result = await pool.query(
        `INSERT INTO project_api_keys (project_id, name, key_hash, key_prefix)
         VALUES ($1, $2, $3, $4)
         RETURNING ${KEY_COLUMNS}`,
        [projectId, name, keyHash, keyPrefix]
    );
    return result.rows[0];
};

const listKeys = async (projectId) => {
    const result = await pool.query(
        `SELECT ${KEY_COLUMNS} FROM project_api_keys
         WHERE project_id = $1 ORDER BY created_at DESC, id DESC`,
        [projectId]
    );
    return result.rows;
};

const countActiveKeys = async (projectId) => {
    const result = await pool.query(
        "SELECT COUNT(*) AS total FROM project_api_keys WHERE project_id = $1 AND revoked_at IS NULL",
        [projectId]
    );
    return Number(result.rows[0].total);
};

const revokeKey = async (projectId, keyId) => {
    const result = await pool.query(
        `UPDATE project_api_keys SET revoked_at = now()
         WHERE project_id = $1 AND id = $2 AND revoked_at IS NULL
         RETURNING ${KEY_COLUMNS}`,
        [projectId, keyId]
    );
    return result.rows[0];
};

// The key hash is looked up directly; the join also yields who owns the project
// so a live event can be routed to the right browser rooms.
const findActiveKey = async (keyHash) => {
    const result = await pool.query(
        `SELECT k.id, k.project_id, p.owner_id, p.name AS project_name
         FROM project_api_keys AS k
         JOIN projects AS p ON p.id = k.project_id
         WHERE k.key_hash = $1 AND k.revoked_at IS NULL`,
        [keyHash]
    );
    return result.rows[0];
};

// Written at most once a minute per key so busy apps do not cause a write per request.
const touchKey = async (keyId) => {
    await pool.query(
        `UPDATE project_api_keys SET last_used_at = now()
         WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
        [keyId]
    );
};

const insertMetrics = async (projectId, snapshots) => {
    for (const data of snapshots) {
        await pool.query(
            "INSERT INTO agent_metrics (project_id, recorded_at, data) VALUES ($1, $2, $3)",
            [projectId, data.recordedAt, JSON.stringify(data.values)]
        );
    }
};

const upsertError = async (projectId, error) => {
    await pool.query(
        `INSERT INTO agent_errors (project_id, fingerprint, name, message, stack, route, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (project_id, fingerprint)
         DO UPDATE SET occurrences = agent_errors.occurrences + 1,
                       last_seen_at = GREATEST(agent_errors.last_seen_at, EXCLUDED.last_seen_at),
                       stack = COALESCE(EXCLUDED.stack, agent_errors.stack),
                       route = COALESCE(EXCLUDED.route, agent_errors.route)`,
        [projectId, error.fingerprint, error.name, error.message, error.stack, error.route, error.seenAt]
    );
};

const pruneAgentData = async (projectId) => {
    await pool.query(
        `DELETE FROM agent_metrics
         WHERE project_id = $1
           AND (recorded_at < now() - make_interval(days => $2)
                OR id IN (SELECT id FROM agent_metrics WHERE project_id = $1
                          ORDER BY recorded_at DESC, id DESC OFFSET $3))`,
        [projectId, KEEP_METRICS_DAYS, KEEP_METRICS_MAX_ROWS]
    );
    await pool.query(
        `DELETE FROM agent_errors
         WHERE project_id = $1
           AND (last_seen_at < now() - make_interval(days => $2)
                OR id IN (SELECT id FROM agent_errors WHERE project_id = $1
                          ORDER BY last_seen_at DESC, id DESC OFFSET $3))`,
        [projectId, KEEP_ERROR_DAYS, KEEP_ERROR_MAX_GROUPS]
    );
};

const listRecentMetrics = async (projectId, limit) => {
    const result = await pool.query(
        `SELECT recorded_at, data FROM agent_metrics
         WHERE project_id = $1 ORDER BY recorded_at DESC, id DESC LIMIT $2`,
        [projectId, limit]
    );
    return result.rows;
};

const listErrors = async (projectId, limit) => {
    const result = await pool.query(
        `SELECT id, fingerprint, name, message, stack, route, occurrences, first_seen_at, last_seen_at
         FROM agent_errors WHERE project_id = $1
         ORDER BY last_seen_at DESC, id DESC LIMIT $2`,
        [projectId, limit]
    );
    return result.rows;
};

const deleteError = async (projectId, errorId) => {
    const result = await pool.query(
        "DELETE FROM agent_errors WHERE project_id = $1 AND id = $2 RETURNING id",
        [projectId, errorId]
    );
    return result.rows[0];
};

module.exports = {
    createKey, listKeys, countActiveKeys, revokeKey, findActiveKey, touchKey,
    insertMetrics, upsertError, pruneAgentData, listRecentMetrics, listErrors, deleteError
};
