const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { sendWebhook, parseWebhookUrl } = require("../src/services/webhookNotifier");

const startReceiver = async (handler) => {
    const received = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", chunk => chunks.push(chunk));
        req.on("end", () => {
            received.push({ method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString() });
            handler(req, res);
        });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return {
        url: `http://127.0.0.1:${server.address().port}/hook`,
        received,
        close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); })
    };
};

test("posts the payload as JSON and reports whether it was accepted", async (t) => {
    const receiver = await startReceiver((req, res) => res.writeHead(204).end());
    t.after(receiver.close);

    const result = await sendWebhook(receiver.url, { text: "hello", event: "down" }, { unsafeAllowPrivateNetwork: true });

    assert.deepEqual(result, { delivered: true, statusCode: 204 });
    assert.equal(receiver.received[0].method, "POST");
    assert.match(receiver.received[0].headers["content-type"], /application\/json/);
    assert.deepEqual(JSON.parse(receiver.received[0].body), { text: "hello", event: "down" });
});

test("an error response is reported as not delivered, and redirects are not followed", async (t) => {
    const receiver = await startReceiver((req, res) => res.writeHead(302, { Location: "http://169.254.169.254/" }).end());
    t.after(receiver.close);
    const redirected = await sendWebhook(receiver.url, {}, { unsafeAllowPrivateNetwork: true });
    assert.deepEqual(redirected, { delivered: false, statusCode: 302 });
    assert.equal(receiver.received.length, 1);

    const failing = await startReceiver((req, res) => res.writeHead(500).end());
    t.after(failing.close);
    assert.equal((await sendWebhook(failing.url, {}, { unsafeAllowPrivateNetwork: true })).delivered, false);
});

test("a receiver that never answers times out", async (t) => {
    const receiver = await startReceiver(() => { /* never respond */ });
    t.after(receiver.close);
    await assert.rejects(
        sendWebhook(receiver.url, {}, { unsafeAllowPrivateNetwork: true, timeoutMs: 200 }),
        error => error.code === "ETIMEDOUT"
    );
});

test("webhook addresses must be public https URLs", async () => {
    assert.equal(parseWebhookUrl("https://hooks.slack.com/services/a/b").hostname, "hooks.slack.com");
    for (const bad of ["http://hooks.example.com/x", "https://localhost/x", "https://127.0.0.1/x",
        "https://169.254.169.254/x", "ftp://example.com", "", "https://user:pw@example.com/x"]) {
        assert.throws(() => parseWebhookUrl(bad), error => error.statusCode === 400, bad);
    }
    await assert.rejects(sendWebhook("https://127.0.0.1/hook", {}), /Private or reserved/);
    await assert.rejects(sendWebhook("http://hooks.example.com/hook", {}), /https/);
});
