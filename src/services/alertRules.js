// Decides when a monitored site should send an alert. Pure functions only, so the
// rules are easy to test and change.
const DAY_MS = 24 * 60 * 60 * 1000;
// One failed check is often a blip (a slow response, a deploy restarting), so
// "down" is only announced after this many failures in a row.
const FAILURES_BEFORE_ALERT = 2;
const CERTIFICATE_WARNING_DAYS = 14;
const CERTIFICATE_REMINDER_MS = 3 * DAY_MS;

/**
 * state: { consecutiveFailures, lastAlertedStatus ('down' or null), certAlertedAt }
 * outcome: { status, certDaysRemaining (number or null) }
 * Returns the alert events to send and the state to store for next time.
 */
const decideAlerts = (state, outcome, now = Date.now()) => {
    const events = [];
    const isDown = outcome.status === "down";
    const consecutiveFailures = isDown ? (state.consecutiveFailures ?? 0) + 1 : 0;
    let lastAlertedStatus = state.lastAlertedStatus ?? null;

    if (isDown && consecutiveFailures >= FAILURES_BEFORE_ALERT && lastAlertedStatus !== "down") {
        events.push("down");
        lastAlertedStatus = "down";
    } else if (!isDown && lastAlertedStatus === "down") {
        events.push("recovered");
        lastAlertedStatus = null;
    }

    let certAlertedAt = state.certAlertedAt ? new Date(state.certAlertedAt).getTime() : null;
    const days = outcome.certDaysRemaining;
    if (days === null || days === undefined || days >= CERTIFICATE_WARNING_DAYS) {
        // Renewed (or no HTTPS): forget the old warning so a future expiry alerts again.
        certAlertedAt = null;
    } else if (certAlertedAt === null || now - certAlertedAt >= CERTIFICATE_REMINDER_MS) {
        events.push("certificate");
        certAlertedAt = now;
    }

    return {
        events,
        state: {
            consecutiveFailures,
            lastAlertedStatus,
            certAlertedAt: certAlertedAt === null ? null : new Date(certAlertedAt)
        }
    };
};

const describeAlert = (event, site, outcome) => {
    const name = site.name || site.url;
    switch (event) {
        case "down":
            return `${name} is down. ${outcome.summary || "Its last checks failed."}`;
        case "recovered":
            return `${name} is back up.`;
        case "certificate":
            return outcome.certDaysRemaining < 0
                ? `The HTTPS certificate for ${name} has expired.`
                : `The HTTPS certificate for ${name} expires in ${outcome.certDaysRemaining} day(s).`;
        case "test":
            return `This is a test alert from DevPulse for ${name}. Alerts are connected.`;
        default:
            return `${name}: ${event}`;
    }
};

// Slack reads "text", Discord reads "content"; sending both makes one payload
// work for either. The structured fields are for people wiring their own receiver.
const buildAlertPayload = (event, site, outcome, now = Date.now()) => {
    const message = describeAlert(event, site, outcome);
    return {
        text: message,
        content: message,
        event,
        site: { name: site.name ?? null, url: site.url },
        check: {
            status: outcome.status ?? null,
            score: outcome.score ?? null,
            certDaysRemaining: outcome.certDaysRemaining ?? null
        },
        sentAt: new Date(now).toISOString()
    };
};

module.exports = {
    decideAlerts,
    describeAlert,
    buildAlertPayload,
    FAILURES_BEFORE_ALERT,
    CERTIFICATE_WARNING_DAYS
};
