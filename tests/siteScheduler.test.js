const test = require("node:test");
const assert = require("node:assert/strict");

const { createSiteScheduler } = require("../src/services/siteScheduler");

const silent = { info() {}, warn() {}, error() {} };
const upResult = { status: "up", score: 95, statusCode: 200, responseTimeMs: 100, issues: [], https: { certificate: { daysRemaining: 90 } } };
const downResult = { status: "down", score: 0, statusCode: null, responseTimeMs: null, issues: [{ message: "The server refused the connection." }] };

const site = (overrides = {}) => ({
    project_id: 7, url: "https://shop.example.com/", name: "Shop", owner_id: 5,
    webhook_url: "https://hooks.example.com/abc", consecutive_failures: 0,
    last_alerted_status: null, cert_alerted_at: null, ...overrides
});

const makeRepository = (claimed) => {
    const calls = { inserted: [], saved: [] };
    return {
        calls,
        claimDueSites: async () => claimed,
        insertCheck: async (projectId, check) => {
            calls.inserted.push({ projectId, check });
            return { id: "1", project_id: projectId, url: check.url, status: check.status, score: check.score,
                status_code: check.statusCode, response_time_ms: check.responseTimeMs,
                checked_at: new Date().toISOString(), trigger: check.trigger, result: check.result };
        },
        saveAlertState: async (projectId, state) => calls.saved.push({ projectId, state })
    };
};

test("a due site is checked, stored as scheduled, published, and its state saved", async () => {
    const repository = makeRepository([site()]);
    const published = [];
    const scheduler = createSiteScheduler({
        repository, logger: silent,
        check: async (url) => { assert.equal(url, "https://shop.example.com/"); return upResult; },
        notify: async () => assert.fail("no alert expected"),
        publish: (project, check) => published.push([project, check])
    });

    await scheduler.tick();

    assert.equal(repository.calls.inserted.length, 1);
    assert.equal(repository.calls.inserted[0].check.trigger, "scheduled");
    assert.deepEqual(published[0][0], { id: 7, owner_id: 5 });
    assert.equal(published[0][1].status, "up");
    assert.equal(repository.calls.saved[0].state.consecutiveFailures, 0);
});

test("the second failure in a row sends one down alert to the webhook", async () => {
    const sent = [];
    const repository = makeRepository([site({ consecutive_failures: 1 })]);
    const scheduler = createSiteScheduler({
        repository, logger: silent,
        check: async () => downResult,
        notify: async (url, payload) => { sent.push({ url, payload }); return { delivered: true, statusCode: 200 }; }
    });

    await scheduler.tick();

    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, "https://hooks.example.com/abc");
    assert.equal(sent[0].payload.event, "down");
    assert.match(sent[0].payload.text, /Shop is down/);
    assert.equal(repository.calls.saved[0].state.lastAlertedStatus, "down");
});

test("no webhook means no alert but the state still advances", async () => {
    const repository = makeRepository([site({ webhook_url: null, consecutive_failures: 1 })]);
    const scheduler = createSiteScheduler({
        repository, logger: silent, check: async () => downResult,
        notify: async () => assert.fail("must not be called")
    });
    await scheduler.tick();
    assert.equal(repository.calls.saved[0].state.lastAlertedStatus, "down");
});

test("a check that throws is stored as a failed check instead of being lost", async () => {
    const repository = makeRepository([site({ webhook_url: null })]);
    const scheduler = createSiteScheduler({
        repository, logger: silent,
        check: async () => { throw Object.assign(new Error("Private or reserved addresses cannot be checked"), { statusCode: 400 }); }
    });
    await scheduler.tick();

    const stored = repository.calls.inserted[0].check;
    assert.equal(stored.status, "down");
    assert.equal(stored.score, 0);
    assert.match(stored.result.issues[0].message, /Private or reserved/);
});

test("one broken site or webhook does not stop the others", async () => {
    const repository = makeRepository([site({ project_id: 1 }), site({ project_id: 2, consecutive_failures: 1 }), site({ project_id: 3 })]);
    const original = repository.insertCheck;
    repository.insertCheck = async (projectId, check) => {
        if (projectId === 1) throw new Error("database hiccup");
        return original(projectId, check);
    };
    const scheduler = createSiteScheduler({
        repository, logger: silent,
        check: async () => downResult,
        notify: async () => { throw new Error("webhook down"); }
    });

    await scheduler.tick();

    assert.deepEqual(repository.calls.inserted.map(call => call.projectId).sort(), [2, 3]);
    assert.equal(repository.calls.saved.length, 2);
});

test("a failing claim is logged and does not crash; overlapping ticks are skipped", async () => {
    const errors = [];
    const failing = createSiteScheduler({
        repository: { claimDueSites: async () => { throw new Error("db down"); } },
        logger: { ...silent, error: (name) => errors.push(name) }
    });
    await failing.tick();
    assert.deepEqual(errors, ["monitor.tick_failed"]);

    let claims = 0;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const slow = createSiteScheduler({
        repository: { claimDueSites: async () => { claims += 1; await gate; return []; } },
        logger: silent
    });
    const first = slow.tick();
    const second = slow.tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(claims, 1, "the second tick joined the running one instead of starting another");
    release();
    await Promise.all([first, second]);
});

test("work is limited to the configured concurrency, and stop waits for a running tick", async () => {
    let running = 0;
    let peak = 0;
    const repository = makeRepository([1, 2, 3, 4, 5, 6].map(id => site({ project_id: id, webhook_url: null })));
    const scheduler = createSiteScheduler({
        repository, logger: silent, concurrency: 2,
        check: async () => {
            running += 1; peak = Math.max(peak, running);
            await new Promise(resolve => setTimeout(resolve, 15));
            running -= 1;
            return upResult;
        }
    });
    const tick = scheduler.tick();
    await scheduler.stop();
    assert.equal(repository.calls.inserted.length, 6, "stop waited for the tick to finish");
    assert.ok(peak <= 2);
    await tick;
    await scheduler.tick();
    assert.equal(repository.calls.inserted.length, 6, "no ticks after stop");
});
