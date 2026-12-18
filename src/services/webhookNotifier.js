// Sends an alert to a user-supplied webhook address (Slack, Discord, or their own
// server). The address is attacker-controlled input, so it goes through the same
// SSRF guard as website checks, only https is accepted, and redirects are never
// followed.
const https = require("node:https");
const http = require("node:http");
const AppError = require("../errors/Apperror");
const { parseTargetUrl, createGuardedLookup } = require("../utils/ssrfGuard");

const USER_AGENT = "DevPulseAlerts/1.0";
const DEFAULT_TIMEOUT_MS = 5000;

const parseWebhookUrl = (raw) => {
    const url = parseTargetUrl(raw);
    if (url.protocol !== "https:") {
        throw new AppError("Webhook addresses must start with https://", 400);
    }
    return url;
};

const sendWebhook = (rawUrl, payload, {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    unsafeAllowPrivateNetwork = false
} = {}) => new Promise((resolve, reject) => {
    // The bypass exists only so tests can talk to a server on 127.0.0.1. It is a
    // function argument; no request field or environment variable reaches it.
    const url = unsafeAllowPrivateNetwork ? new URL(rawUrl) : parseWebhookUrl(rawUrl);
    const transport = url.protocol === "https:" ? https : http;
    const body = JSON.stringify(payload);
    let settled = false;
    const settle = (action, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        action(value);
    };
    let request;
    const deadline = setTimeout(() => {
        request?.destroy(Object.assign(new Error("Timed out"), { code: "ETIMEDOUT" }));
    }, timeoutMs);

    request = transport.request(url, {
        method: "POST",
        agent: false,
        lookup: unsafeAllowPrivateNetwork ? undefined : createGuardedLookup(),
        headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
            "User-Agent": USER_AGENT
        }
    }, (response) => {
        // The reply body is not needed; draining it lets the socket close cleanly.
        response.resume();
        response.on("close", () => settle(resolve, {
            delivered: response.statusCode >= 200 && response.statusCode < 300,
            statusCode: response.statusCode
        }));
    });
    request.on("error", error => settle(reject, error));
    request.end(body);
});

module.exports = { sendWebhook, parseWebhookUrl };
