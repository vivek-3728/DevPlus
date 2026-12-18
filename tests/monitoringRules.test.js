const test = require("node:test");
const assert = require("node:assert/strict");

const { decideAlerts, buildAlertPayload, describeAlert } = require("../src/services/alertRules");
const { computeStats, buildIncidents } = require("../src/services/siteStats");
const { toSite, toCheck } = require("../src/services/siteMappers");

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-10T12:00:00Z");
const fresh = { consecutiveFailures: 0, lastAlertedStatus: null, certAlertedAt: null };

test("one failed check is not announced, the second in a row is", () => {
    const first = decideAlerts(fresh, { status: "down", certDaysRemaining: null }, NOW);
    assert.deepEqual(first.events, []);
    assert.equal(first.state.consecutiveFailures, 1);

    const second = decideAlerts(first.state, { status: "down", certDaysRemaining: null }, NOW);
    assert.deepEqual(second.events, ["down"]);
    assert.equal(second.state.lastAlertedStatus, "down");

    const third = decideAlerts(second.state, { status: "down", certDaysRemaining: null }, NOW);
    assert.deepEqual(third.events, [], "no repeat alert while it stays down");
});

test("a blip that recovers before the second failure sends nothing", () => {
    const blip = decideAlerts(fresh, { status: "down" }, NOW);
    const back = decideAlerts(blip.state, { status: "up" }, NOW);
    assert.deepEqual(back.events, []);
    assert.equal(back.state.consecutiveFailures, 0);
});

test("recovery is announced once after a down alert", () => {
    const down = { consecutiveFailures: 5, lastAlertedStatus: "down", certAlertedAt: null };
    const recovered = decideAlerts(down, { status: "up" }, NOW);
    assert.deepEqual(recovered.events, ["recovered"]);
    assert.equal(recovered.state.lastAlertedStatus, null);
    assert.deepEqual(decideAlerts(recovered.state, { status: "up" }, NOW).events, []);
    // Degraded is still answering, so it also counts as recovered.
    assert.deepEqual(decideAlerts(down, { status: "degraded" }, NOW).events, ["recovered"]);
});

test("degraded alone never alerts", () => {
    assert.deepEqual(decideAlerts(fresh, { status: "degraded", certDaysRemaining: 90 }, NOW).events, []);
});

test("certificate warnings start under 14 days, repeat every 3 days, and reset after renewal", () => {
    const first = decideAlerts(fresh, { status: "up", certDaysRemaining: 10 }, NOW);
    assert.deepEqual(first.events, ["certificate"]);

    const soon = decideAlerts(first.state, { status: "up", certDaysRemaining: 9 }, NOW + DAY);
    assert.deepEqual(soon.events, [], "too soon for a reminder");

    const later = decideAlerts(first.state, { status: "up", certDaysRemaining: 7 }, NOW + 3 * DAY);
    assert.deepEqual(later.events, ["certificate"]);

    const renewed = decideAlerts(later.state, { status: "up", certDaysRemaining: 80 }, NOW + 4 * DAY);
    assert.deepEqual(renewed.events, []);
    assert.equal(renewed.state.certAlertedAt, null);
    assert.deepEqual(decideAlerts(renewed.state, { status: "up", certDaysRemaining: 5 }, NOW + 5 * DAY).events, ["certificate"]);

    assert.deepEqual(decideAlerts(fresh, { status: "up", certDaysRemaining: -2 }, NOW).events, ["certificate"]);
    assert.deepEqual(decideAlerts(fresh, { status: "up", certDaysRemaining: null }, NOW).events, []);
});

test("alert payloads work for Slack and Discord and say what happened", () => {
    const payload = buildAlertPayload("down", { name: "Shop", url: "https://shop.example.com/" },
        { status: "down", score: 0, summary: "The server refused the connection." }, NOW);
    assert.equal(payload.text, payload.content);
    assert.match(payload.text, /Shop is down\. The server refused the connection\./);
    assert.equal(payload.event, "down");
    assert.equal(payload.sentAt, "2026-12-10T12:00:00.000Z");
    assert.match(describeAlert("certificate", { name: "Shop" }, { certDaysRemaining: -1 }), /has expired/);
    assert.match(describeAlert("certificate", { name: "Shop" }, { certDaysRemaining: 6 }), /expires in 6 day/);
    assert.match(describeAlert("test", { name: "Shop" }, {}), /test alert/);
});

const row = (hoursAgo, status, ms = 100) => ({
    status, response_time_ms: ms, checked_at: new Date(NOW - hoursAgo * 60 * 60 * 1000)
});

test("uptime is the share of checks that were not down, per window", () => {
    const stats = computeStats([
        row(1, "up"), row(2, "up"), row(3, "down"), row(4, "degraded"),
        row(30, "up"), row(100, "down"), row(400, "up")
    ], NOW);
    assert.deepEqual(stats.uptime.last24h, { uptimePercent: 75, checks: 4 });
    assert.deepEqual(stats.uptime.last7d, { uptimePercent: 66.67, checks: 6 });
    assert.deepEqual(stats.uptime.last30d, { uptimePercent: 71.43, checks: 7 });
    assert.equal(stats.averageResponseMs24h, 100);
});

test("with no checks the numbers are empty, not zero", () => {
    const stats = computeStats([], NOW);
    assert.deepEqual(stats.uptime.last24h, { uptimePercent: null, checks: 0 });
    assert.equal(stats.averageResponseMs24h, null);
    assert.deepEqual(stats.incidents, []);
});

test("incidents are runs of down checks, newest first, with open ones marked", () => {
    const rows = [row(10, "up"), row(9, "down"), row(8, "down"), row(7, "up"), row(5, "up"), row(2, "down"), row(1, "down")];
    const incidents = buildIncidents(rows);
    assert.equal(incidents.length, 2);
    assert.equal(incidents[0].ongoing, true);
    assert.equal(incidents[0].resolvedAt, null);
    assert.equal(incidents[0].failedChecks, 2);
    assert.equal(incidents[1].ongoing, false);
    assert.equal(incidents[1].durationMs, 2 * 60 * 60 * 1000);
    assert.equal(incidents[1].failedChecks, 2);
});

test("only the newest ten incidents are returned", () => {
    const rows = [];
    for (let i = 0; i < 30; i += 1) rows.push(row(100 - i * 2, i % 2 === 0 ? "down" : "up"));
    assert.equal(buildIncidents(rows).length, 10);
});

test("the API never exposes the webhook address, only its host", () => {
    const site = toSite({
        project_id: 7, url: "https://shop.example.com/", created_at: "c", updated_at: "u",
        check_interval_minutes: 15, next_check_at: "n",
        webhook_url: "https://hooks.slack.com/services/T000/B000/SECRETTOKEN"
    });
    assert.equal(site.monitoring.webhookHost, "hooks.slack.com");
    assert.equal(site.monitoring.intervalMinutes, 15);
    assert.doesNotMatch(JSON.stringify(site), /SECRETTOKEN/);
    assert.equal(toSite({ project_id: 1, url: "x" }).monitoring.webhookHost, null);
});

test("old checks keep their summary with an empty report", () => {
    const check = toCheck({ id: "3", project_id: 7, url: "u", status: "up", score: 90, result: null });
    assert.equal(check.result, null);
    assert.equal(check.id, 3);
    assert.equal(check.trigger, "manual");
});
