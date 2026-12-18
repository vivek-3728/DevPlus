// SQL for monitored websites, their checkup history and monitoring settings.
const pool = require("../config/db");

// History kept per project: 30 days, and never more than this many rows.
const KEEP_DAYS = 30;
const KEEP_MAX_ROWS = 10000;
// Only the newest checks keep their full report. Older rows keep the summary
// columns (status, score, timings), which is all that uptime and charts need.
const KEEP_FULL_REPORTS = 50;

const SITE_COLUMNS = `project_id, url, created_at, updated_at, check_interval_minutes,
    next_check_at, webhook_url, verification_token, verified_at, verified_host,
    status_slug, status_public`;
const CHECK_COLUMNS = `id, project_id, url, status, score, status_code,
    response_time_ms, result, checked_at, trigger`;

const upsertSite = async (projectId, url, hostname) => {
    // Everything that depends on proving ownership survives only if the host is
    // unchanged; a new host starts again unverified, unscheduled and unpublished.
    const result = await pool.query(
        `INSERT INTO project_sites (project_id, url)
         VALUES ($1, $2)
         ON CONFLICT (project_id)
         DO UPDATE SET url = EXCLUDED.url, updated_at = now(),
                       consecutive_failures = 0, last_alerted_status = NULL,
                       verified_at = CASE WHEN project_sites.verified_host = $3::text THEN project_sites.verified_at END,
                       verification_token = CASE WHEN project_sites.verified_host = $3::text THEN project_sites.verification_token END,
                       check_interval_minutes = CASE WHEN project_sites.verified_host = $3::text THEN project_sites.check_interval_minutes END,
                       next_check_at = CASE WHEN project_sites.verified_host = $3::text THEN project_sites.next_check_at END,
                       status_public = COALESCE(project_sites.verified_host = $3::text AND project_sites.status_public, FALSE),
                       verified_host = CASE WHEN project_sites.verified_host = $3::text THEN project_sites.verified_host END
         RETURNING ${SITE_COLUMNS}`,
        [projectId, url, hostname ?? null]
    );
    return result.rows[0];
};

const getSite = async (projectId) => {
    const result = await pool.query(
        `SELECT ${SITE_COLUMNS} FROM project_sites WHERE project_id = $1`,
        [projectId]
    );
    return result.rows[0];
};

const pruneHistory = async (projectId) => {
    await pool.query(
        `DELETE FROM site_checks
         WHERE project_id = $1
           AND (checked_at < now() - make_interval(days => $2)
                OR id IN (SELECT id FROM site_checks
                          WHERE project_id = $1
                          ORDER BY checked_at DESC, id DESC
                          OFFSET $3))`,
        [projectId, KEEP_DAYS, KEEP_MAX_ROWS]
    );
    await pool.query(
        `UPDATE site_checks SET result = NULL
         WHERE id IN (SELECT id FROM site_checks
                      WHERE project_id = $1 AND result IS NOT NULL
                      ORDER BY checked_at DESC, id DESC
                      OFFSET $2)`,
        [projectId, KEEP_FULL_REPORTS]
    );
};

const insertCheck = async (projectId, check) => {
    const result = await pool.query(
        `INSERT INTO site_checks
            (project_id, url, status, score, status_code, response_time_ms, result, trigger)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING ${CHECK_COLUMNS}`,
        [
            projectId,
            check.url,
            check.status,
            check.score,
            check.statusCode ?? null,
            check.responseTimeMs ?? null,
            // node-postgres sends this as JSON text for the JSONB column.
            JSON.stringify(check.result),
            check.trigger ?? "manual"
        ]
    );
    await pruneHistory(projectId);
    return result.rows[0];
};

const getLatestCheck = async (projectId) => {
    const result = await pool.query(
        `SELECT ${CHECK_COLUMNS} FROM site_checks
         WHERE project_id = $1
         ORDER BY checked_at DESC, id DESC
         LIMIT 1`,
        [projectId]
    );
    return result.rows[0];
};

const listChecks = async (projectId, { limit, offset }) => {
    const [countResult, pageResult] = await Promise.all([
        pool.query("SELECT COUNT(*) AS total FROM site_checks WHERE project_id = $1", [projectId]),
        pool.query(
            `SELECT ${CHECK_COLUMNS} FROM site_checks
             WHERE project_id = $1
             ORDER BY checked_at DESC, id DESC
             LIMIT $2 OFFSET $3`,
            [projectId, limit, offset]
        )
    ]);
    return {
        // COUNT is a bigint, which node-postgres returns as text.
        total: Number(countResult.rows[0].total),
        checks: pageResult.rows
    };
};

// Just the columns uptime maths needs, oldest first.
const listStatusSeries = async (projectId, days) => {
    const result = await pool.query(
        `SELECT status, response_time_ms, checked_at
         FROM site_checks
         WHERE project_id = $1 AND checked_at >= now() - make_interval(days => $2)
         ORDER BY checked_at ASC
         LIMIT 20000`,
        [projectId, days]
    );
    return result.rows;
};

/**
 * One row per project with its website address, monitoring interval and newest
 * checkup, for the dashboard. LEFT JOINs keep projects that have no URL or no
 * checkup yet; LATERAL lets the subquery pick each project's own newest check.
 */
const listOverview = async ({ ownerId, limit }) => {
    const result = await pool.query(
        `SELECT p.id, p.name, p.environment, p.owner_id,
                s.url, s.check_interval_minutes,
                c.id AS check_id, c.status, c.score, c.status_code,
                c.response_time_ms, c.checked_at
         FROM projects AS p
         LEFT JOIN project_sites AS s ON s.project_id = p.id
         LEFT JOIN LATERAL (
             SELECT id, status, score, status_code, response_time_ms, checked_at
             FROM site_checks
             WHERE project_id = p.id
             ORDER BY checked_at DESC, id DESC
             LIMIT 1
         ) AS c ON TRUE
         WHERE ($1::int IS NULL OR p.owner_id = $1)
         ORDER BY p.id DESC
         LIMIT $2`,
        [ownerId ?? null, limit]
    );
    return result.rows;
};

const updateMonitoring = async (projectId, { intervalMinutes, webhookUrl }) => {
    const result = await pool.query(
        `UPDATE project_sites
         SET check_interval_minutes = $2::int,
             webhook_url = $3,
             next_check_at = CASE WHEN $2::int IS NULL THEN NULL
                                  ELSE now() + make_interval(mins => $2::int) END,
             updated_at = now()
         WHERE project_id = $1
         RETURNING ${SITE_COLUMNS}`,
        [projectId, intervalMinutes ?? null, webhookUrl ?? null]
    );
    return result.rows[0];
};

const ensureVerificationToken = async (projectId, token) => {
    const result = await pool.query(
        `UPDATE project_sites SET verification_token = COALESCE(verification_token, $2)
         WHERE project_id = $1 RETURNING ${SITE_COLUMNS}`,
        [projectId, token]
    );
    return result.rows[0];
};

const markVerified = async (projectId, hostname, token) => {
    // The token is part of the match so a token that changed mid-check cannot verify.
    const result = await pool.query(
        `UPDATE project_sites SET verified_at = now(), verified_host = $2
         WHERE project_id = $1 AND verification_token = $3
         RETURNING ${SITE_COLUMNS}`,
        [projectId, hostname, token]
    );
    return result.rows[0];
};

const setStatusPage = async (projectId, enabled, slug) => {
    const result = await pool.query(
        `UPDATE project_sites
         SET status_public = $2, status_slug = COALESCE(status_slug, $3)
         WHERE project_id = $1 AND verified_at IS NOT NULL
         RETURNING ${SITE_COLUMNS}`,
        [projectId, enabled, slug]
    );
    return result.rows[0];
};

const findPublicBySlug = async (slug) => {
    const result = await pool.query(
        `SELECT s.project_id, s.url, p.name
         FROM project_sites AS s JOIN projects AS p ON p.id = s.project_id
         WHERE s.status_slug = $1 AND s.status_public AND s.verified_at IS NOT NULL`,
        [slug]
    );
    return result.rows[0];
};

const getWebhookUrl = async (projectId) => {
    const result = await pool.query(
        "SELECT webhook_url FROM project_sites WHERE project_id = $1",
        [projectId]
    );
    return result.rows[0]?.webhook_url ?? null;
};

const countMonitoredByOwner = async (ownerId) => {
    const result = await pool.query(
        `SELECT COUNT(*) AS total
         FROM project_sites AS s
         JOIN projects AS p ON p.id = s.project_id
         WHERE p.owner_id = $1 AND s.check_interval_minutes IS NOT NULL`,
        [ownerId]
    );
    return Number(result.rows[0].total);
};

/**
 * Atomically take up to `limit` sites that are due and push their next check
 * time forward. FOR UPDATE SKIP LOCKED means two server instances never claim
 * the same site, and a crash mid-check simply waits for the next interval.
 */
const claimDueSites = async (limit) => {
    const result = await pool.query(
        `WITH due AS (
             SELECT project_id FROM project_sites
             WHERE check_interval_minutes IS NOT NULL AND verified_at IS NOT NULL
               AND next_check_at <= now()
             ORDER BY next_check_at
             LIMIT $1
             FOR UPDATE SKIP LOCKED
         ), claimed AS (
             UPDATE project_sites AS s
             SET next_check_at = now() + make_interval(mins => s.check_interval_minutes)
             FROM due
             WHERE s.project_id = due.project_id
             RETURNING s.project_id, s.url, s.webhook_url, s.consecutive_failures,
                       s.last_alerted_status, s.cert_alerted_at
         )
         SELECT claimed.*, p.name, p.owner_id, p.environment
         FROM claimed JOIN projects AS p ON p.id = claimed.project_id`,
        [limit]
    );
    return result.rows;
};

const saveAlertState = async (projectId, state) => {
    await pool.query(
        `UPDATE project_sites
         SET consecutive_failures = $2, last_alerted_status = $3, cert_alerted_at = $4
         WHERE project_id = $1`,
        [projectId, state.consecutiveFailures, state.lastAlertedStatus, state.certAlertedAt]
    );
};

module.exports = {
    upsertSite,
    getSite,
    insertCheck,
    getLatestCheck,
    listChecks,
    listStatusSeries,
    listOverview,
    updateMonitoring,
    getWebhookUrl,
    ensureVerificationToken,
    markVerified,
    setStatusPage,
    findPublicBySlug,
    countMonitoredByOwner,
    claimDueSites,
    saveAlertState,
    KEEP_DAYS,
    KEEP_MAX_ROWS,
    KEEP_FULL_REPORTS
};
