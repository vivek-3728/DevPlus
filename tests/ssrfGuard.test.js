const test = require("node:test");
const assert = require("node:assert/strict");

const {
    isPublicAddress,
    parseTargetUrl,
    resolvePublicAddresses,
    createGuardedLookup
} = require("../src/utils/ssrfGuard");

test("public addresses are allowed and private or reserved ones are not", () => {
    const allowed = ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "2001:4860:4860::8888"];
    const refused = [
        "127.0.0.1", "127.1.2.3", "10.0.0.5", "172.16.0.1", "172.31.255.255",
        "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
        "255.255.255.255", "198.18.0.1", "::1", "::", "fe80::1", "fc00::1", "fd12::1",
        "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "0:0:0:0:0:ffff:7f00:1", "::FFFF:A9FE:A9FE", "::ffff:10.0.0.1", "2001:db8::1",
        "64:ff9b::7f00:1", "fe80::1%eth0", "not-an-ip", "", undefined, 42
    ];
    for (const address of allowed) assert.equal(isPublicAddress(address), true, address);
    for (const address of refused) assert.equal(isPublicAddress(address), false, String(address));
});

test("parseTargetUrl accepts public sites and fills in https", () => {
    assert.equal(parseTargetUrl("example.com").href, "https://example.com/");
    assert.equal(parseTargetUrl("  http://Example.com/path?x=1#frag ").href, "http://example.com/path?x=1");
    assert.equal(parseTargetUrl("https://example.com:8443/").port, "8443");
    assert.equal(parseTargetUrl("https://8.8.8.8/").hostname, "8.8.8.8");
});

test("parseTargetUrl rejects dangerous or unsupported addresses", () => {
    const rejected = [
        "", "   ", undefined, null, 5,
        "ftp://example.com", "file:///etc/passwd", "javascript:alert(1)", "gopher://example.com",
        "http://localhost", "http://localhost:5000", "http://app.localhost",
        "http://intranet", "http://printer.local", "http://db.internal", "http://example",
        "http://127.0.0.1", "http://127.0.0.1:5000", "http://2130706433", "http://0x7f.0.0.1",
        "http://0177.0.0.1", "http://[::1]/", "http://[::ffff:127.0.0.1]/",
        "http://169.254.169.254/latest/meta-data", "http://10.0.0.1", "http://192.168.0.1",
        "http://user:pass@example.com", "https://example.com:22", "https://example.com:5432",
        `https://example.com/${"a".repeat(2100)}`
    ];
    for (const value of rejected) {
        assert.throws(() => parseTargetUrl(value), error => error.statusCode === 400
            || error.status === 400, String(value).slice(0, 60));
    }
});

const fakeLookup = (addresses, error) => (hostname, options, callback) => {
    assert.equal(options.all, true);
    if (error) return callback(error);
    callback(null, addresses);
};

test("resolvePublicAddresses returns addresses only when all are public", async () => {
    const good = [{ address: "93.184.216.34", family: 4 }];
    assert.deepEqual(await resolvePublicAddresses("example.com", fakeLookup(good)), good);

    await assert.rejects(
        resolvePublicAddresses("evil.test", fakeLookup([{ address: "127.0.0.1", family: 4 }])),
        /Private or reserved/
    );
    await assert.rejects(
        resolvePublicAddresses("mixed.test", fakeLookup([
            { address: "93.184.216.34", family: 4 },
            { address: "10.0.0.9", family: 4 }
        ])),
        /Private or reserved/
    );
    await assert.rejects(
        resolvePublicAddresses("gone.test", fakeLookup([], Object.assign(new Error("x"), { code: "ENOTFOUND" }))),
        /could not be resolved/
    );
    await assert.rejects(resolvePublicAddresses("empty.test", fakeLookup([])), /could not be resolved/);
});

test("guarded lookup supports both callback shapes used by net.connect", async () => {
    const lookup = createGuardedLookup(fakeLookupAny([{ address: "93.184.216.34", family: 4 }]));

    const single = await new Promise((resolve, reject) =>
        lookup("example.com", {}, (error, address, family) =>
            error ? reject(error) : resolve({ address, family })));
    assert.deepEqual(single, { address: "93.184.216.34", family: 4 });

    const many = await new Promise((resolve, reject) =>
        lookup("example.com", { all: true }, (error, list) => error ? reject(error) : resolve(list)));
    assert.deepEqual(many, [{ address: "93.184.216.34", family: 4 }]);

    const blockedLookup = createGuardedLookup(fakeLookupAny([{ address: "169.254.169.254", family: 4 }]));
    const failure = await new Promise(resolve =>
        blockedLookup("rebind.test", { all: true }, error => resolve(error)));
    assert.match(failure.message, /Private or reserved/);
});

function fakeLookupAny(addresses) {
    return (hostname, options, callback) => callback(null, addresses);
}
