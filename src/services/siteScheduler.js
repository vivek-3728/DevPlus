// Runs monitored sites on their schedule. Every tick it claims the sites that are
// due (see siteRepository.claimDueSites), checks them a few at a time, stores the
// results, tells connected browsers, and sends webhook alerts when the rules say so.
//
// It runs inside the API process, so a deployment needs only the API and
// PostgreSQL: no Redis, no separate worker.
const siteRepository = require("../repositories/siteRepository");
const { runSiteCheck } = require("./siteChecker");
const { sendWebhook } = require("./webhookNotifier");
const { decideAlerts, buildAlertPayload } = require("./alertRules");
const { toCheck } = require("./siteMappers");
const { getErrorLogMessage } = require("../utils/errorDiagnostics");
const { logger: defaultLogger } = require("../utils/structuredLogger");

const DEFAULT_TICK_MS = 30 * 1000;
const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_CONCURRENCY = 3;

// A check that throws (for example, the domain now points at a forbidden address)
// is recorded as a failed check so the owner sees it instead of silence.
const failedResult = (url, error) => ({
    checkedUrl: url,
    finalUrl: null,
    reachable: false,
    statusCode: null,
    responseTimeMs: null,
    redirects: [],
    https: null,
    health: null,
    page: null,
    status: "down",
    score: 0,
    grade: "F",
    issues: [{
        code: "check_refused",
        severity: "critical",
        message: error?.statusCode === 400
            ? `The check was refused: ${error.message}.`
            : "The check could not be completed."
    }],
    securityHeaders: { present: [], missing: [] },
    durationMs: 0,
    checkedAt: new Date().toISOString()
});

const runPool = async (items, concurrency, worker) => {
    const queue = [...items];
    const runners = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
        while (queue.length > 0) await worker(queue.shift());
    });
    await Promise.all(runners);
};

const createSiteScheduler = ({
    repository = siteRepository,
    check = runSiteCheck,
    notify = sendWebhook,
    publish = () => {},
    logger = defaultLogger,
    tickMs = DEFAULT_TICK_MS,
    batchSize = DEFAULT_BATCH_SIZE,
    concurrency = DEFAULT_CONCURRENCY,
    now = Date.now
} = {}) => {
    let timer = null;
    let activeTick = null;
    let stopped = false;

    const processSite = async (site) => {
        let result;
        try {
            result = await check(site.url);
        } catch (error) {
            logger.warn("monitor.check_refused", { projectId: site.project_id, message: getErrorLogMessage(error) });
            result = failedResult(site.url, error);
        }

        const saved = await repository.insertCheck(site.project_id, {
            url: site.url,
            status: result.status,
            score: result.score,
            statusCode: result.statusCode,
            responseTimeMs: result.responseTimeMs,
            result,
            trigger: "scheduled"
        });

        try {
            publish({ id: site.project_id, owner_id: site.owner_id }, toCheck(saved));
        } catch (error) {
            logger.warn("monitor.publish_failed", { projectId: site.project_id, message: getErrorLogMessage(error) });
        }

        const outcome = {
            status: result.status,
            score: result.score,
            certDaysRemaining: result.https?.certificate?.daysRemaining ?? null,
            summary: result.issues?.[0]?.message
        };
        const decision = decideAlerts({
            consecutiveFailures: site.consecutive_failures,
            lastAlertedStatus: site.last_alerted_status,
            certAlertedAt: site.cert_alerted_at
        }, outcome, now());
        await repository.saveAlertState(site.project_id, decision.state);

        if (!site.webhook_url) return;
        for (const event of decision.events) {
            try {
                const delivery = await notify(site.webhook_url, buildAlertPayload(
                    event, { name: site.name, url: site.url }, outcome, now()));
                logger.info("monitor.alert_sent", {
                    projectId: site.project_id, event, delivered: delivery.delivered, statusCode: delivery.statusCode
                });
            } catch (error) {
                // A broken webhook must never stop monitoring.
                logger.warn("monitor.alert_failed", { projectId: site.project_id, event, message: getErrorLogMessage(error) });
            }
        }
    };

    const tick = () => {
        if (stopped) return Promise.resolve();
        // Overlapping ticks would double the outbound load; skip while one runs.
        if (activeTick) return activeTick;
        activeTick = (async () => {
            const due = await repository.claimDueSites(batchSize);
            await runPool(due, concurrency, async (site) => {
                try {
                    await processSite(site);
                } catch (error) {
                    logger.error("monitor.site_failed", { projectId: site.project_id, message: getErrorLogMessage(error) });
                }
            });
        })()
            .catch(error => logger.error("monitor.tick_failed", { message: getErrorLogMessage(error) }))
            .finally(() => { activeTick = null; });
        return activeTick;
    };

    return {
        tick,
        start() {
            if (timer || stopped) return;
            timer = setInterval(tick, tickMs);
            timer.unref();
            logger.info("monitor.started", { tickMs, batchSize, concurrency });
        },
        // Waits for a running tick so shutdown never cuts a check in half.
        async stop() {
            stopped = true;
            if (timer) clearInterval(timer);
            timer = null;
            await activeTick;
        }
    };
};

module.exports = { createSiteScheduler, failedResult };
