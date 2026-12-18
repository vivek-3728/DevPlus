// Uptime numbers and incident history from a project's recent checks.
// Pure functions: the repository supplies rows, this turns them into statistics.
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_INCIDENTS = 10;

const timeOf = (row) => new Date(row.checked_at ?? row.checkedAt).getTime();

const uptimeFor = (rows, since) => {
    const inWindow = rows.filter(row => timeOf(row) >= since);
    if (inWindow.length === 0) return { uptimePercent: null, checks: 0 };
    const down = inWindow.filter(row => row.status === "down").length;
    return {
        // A degraded site still answers, so only "down" counts against uptime.
        uptimePercent: Math.round(((inWindow.length - down) / inWindow.length) * 10000) / 100,
        checks: inWindow.length
    };
};

/**
 * An incident is a run of consecutive "down" checks. It starts at the first
 * failed check and ends at the next check that was not down (or is still open).
 */
const buildIncidents = (rows) => {
    const incidents = [];
    let open = null;
    for (const row of rows) {
        const at = timeOf(row);
        if (row.status === "down") {
            if (!open) open = { startedAt: at, failedChecks: 0 };
            open.failedChecks += 1;
        } else if (open) {
            incidents.push({ ...open, resolvedAt: at });
            open = null;
        }
    }
    if (open) incidents.push({ ...open, resolvedAt: null });

    return incidents
        .map(incident => ({
            startedAt: new Date(incident.startedAt).toISOString(),
            resolvedAt: incident.resolvedAt === null ? null : new Date(incident.resolvedAt).toISOString(),
            durationMs: incident.resolvedAt === null ? null : incident.resolvedAt - incident.startedAt,
            failedChecks: incident.failedChecks,
            ongoing: incident.resolvedAt === null
        }))
        .reverse()
        .slice(0, MAX_INCIDENTS);
};

const computeStats = (rows, now = Date.now()) => {
    const sorted = [...rows].sort((a, b) => timeOf(a) - timeOf(b));
    const last24h = sorted.filter(row => timeOf(row) >= now - DAY_MS);
    const timed = last24h.filter(row => Number.isFinite(row.response_time_ms ?? row.responseTimeMs));
    const averageResponseMs = timed.length === 0
        ? null
        : Math.round(timed.reduce((sum, row) => sum + (row.response_time_ms ?? row.responseTimeMs), 0) / timed.length);

    return {
        uptime: {
            last24h: uptimeFor(sorted, now - DAY_MS),
            last7d: uptimeFor(sorted, now - 7 * DAY_MS),
            last30d: uptimeFor(sorted, now - 30 * DAY_MS)
        },
        averageResponseMs24h: averageResponseMs,
        incidents: buildIncidents(sorted)
    };
};

module.exports = { computeStats, buildIncidents, uptimeFor };
