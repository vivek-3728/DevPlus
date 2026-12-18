// Converts database rows into the shapes the API returns.
const hostOf = (value) => {
    try {
        return new URL(value).host;
    } catch {
        return null;
    }
};

// Verification is tied to one hostname, so it counts only while the saved
// address still has that hostname.
const hostnameOf = (value) => {
    try {
        return new URL(value).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    } catch {
        return null;
    }
};

const isVerified = (row) => Boolean(row.verified_at) && row.verified_host === hostnameOf(row.url);

const toSite = (row) => row && ({
    projectId: row.project_id,
    url: row.url,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    verification: { verified: isVerified(row), host: hostnameOf(row.url) },
    statusPage: { enabled: row.status_public === true && isVerified(row), slug: row.status_slug ?? null },
    monitoring: {
        intervalMinutes: row.check_interval_minutes ?? null,
        nextCheckAt: row.next_check_at ?? null,
        // A webhook address is a secret (it often contains a token), so only its
        // host is ever sent back to the browser.
        webhookHost: row.webhook_url ? hostOf(row.webhook_url) : null
    }
});

const toCheck = (row) => row && ({
    id: Number(row.id),
    projectId: row.project_id,
    url: row.url,
    status: row.status,
    score: row.score,
    statusCode: row.status_code,
    responseTimeMs: row.response_time_ms,
    checkedAt: row.checked_at,
    trigger: row.trigger ?? "manual",
    // Older scheduled checks keep only their summary; the full report is null.
    result: row.result ?? null
});

module.exports = { toSite, toCheck, hostOf, hostnameOf, isVerified };
