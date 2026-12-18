// Guards every outbound request made on behalf of a user-supplied URL.
//
// Why this exists: the checkup feature makes DevPulse's own server fetch any
// address a stranger types in. Without limits, someone could point it at
// localhost, the database, or a cloud provider's metadata address and read
// private data (an SSRF, or server-side request forgery, attack). So every URL
// must be a public http(s) address, and the IP address actually connected to
// is checked again at connection time to defeat DNS tricks.
const dns = require("node:dns");
const net = require("node:net");
const AppError = require("../errors/Apperror");

const MAX_URL_LENGTH = 2048;
const ALLOWED_PORTS = new Set(["", "80", "443", "8080", "8443"]);
const BLOCKED_HOST_SUFFIXES = [
    ".localhost", ".local", ".internal", ".localdomain", ".lan", ".home.arpa", ".intranet"
];

const blockedRanges = new net.BlockList();
[
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
    ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
    ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
    ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]
].forEach(([address, prefix]) => blockedRanges.addSubnet(address, prefix, "ipv4"));
[
    ["::", 128], ["::1", 128], ["64:ff9b::", 96],
    ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23], ["2001:db8::", 32],
    ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]
].forEach(([address, prefix]) => blockedRanges.addSubnet(address, prefix, "ipv6"));

const DOTTED_IPV4_MAPPED = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

// True only for a globally routable address. Anything unparseable is refused.
const isPublicAddress = (address) => {
    if (typeof address !== "string" || address.includes("%")) return false;
    let candidate = address;
    const mapped = DOTTED_IPV4_MAPPED.exec(candidate);
    if (mapped) candidate = mapped[1];

    const family = net.isIP(candidate);
    if (family === 0) return false;
    // Node's BlockList treats an IPv4-mapped IPv6 address as its IPv4 form, which
    // is why ::ffff:0:0/96 is not listed above (it would block every IPv4 address).
    // Mapped forms with hex digits (::ffff:7f00:1) are refused outright instead.
    if (family === 6 && /^(?:0{0,4}:){0,5}ffff:/i.test(candidate)) return false;
    return !blockedRanges.check(candidate, family === 4 ? "ipv4" : "ipv6");
};

const blocked = (message) => new AppError(message, 400);

// The code lets callers tell "this site's DNS is broken" (an outage worth
// reporting) apart from "this address is forbidden" (a rejected request).
const tagged = (message, code) => Object.assign(new AppError(message, 400), { code });

/**
 * Validate and normalize a user-supplied site address (no network access).
 * Accepts "example.com" as shorthand for "https://example.com".
 */
const parseTargetUrl = (rawUrl) => {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) {
        throw blocked("URL is required");
    }
    let text = rawUrl.trim();
    if (text.length > MAX_URL_LENGTH) throw blocked("URL is too long");
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;

    let url;
    try {
        url = new URL(text);
    } catch {
        throw blocked("URL is not valid");
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw blocked("Only http and https URLs can be checked");
    }
    if (url.username || url.password) {
        throw blocked("URLs containing a username or password are not allowed");
    }
    if (!ALLOWED_PORTS.has(url.port)) {
        throw blocked("Only ports 80, 443, 8080 and 8443 can be checked");
    }

    const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    if (!hostname) throw blocked("URL is not valid");

    if (net.isIP(hostname)) {
        // Connecting to an IP literal never performs a DNS lookup, so it must be
        // judged here. new URL() already normalizes tricks such as decimal,
        // octal or hex IPv4 forms into dotted notation.
        if (!isPublicAddress(hostname)) {
            throw blocked("Private or reserved addresses cannot be checked");
        }
    } else {
        if (!hostname.includes(".")
            || hostname === "localhost"
            || BLOCKED_HOST_SUFFIXES.some(suffix => hostname.endsWith(suffix))) {
            throw blocked("Only public websites can be checked");
        }
    }

    url.hash = "";
    return url;
};

// Resolve a hostname and demand that EVERY address it returns is public.
// Requiring all of them stops a name that mixes public and private records.
const resolvePublicAddresses = (hostname, lookup = dns.lookup) => new Promise((resolve, reject) => {
    lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
        if (error) {
            return reject(tagged("The site's domain name could not be resolved", "DNS_FAILURE"));
        }
        if (!Array.isArray(addresses) || addresses.length === 0) {
            return reject(tagged("The site's domain name could not be resolved", "DNS_FAILURE"));
        }
        if (!addresses.every(entry => isPublicAddress(entry.address))) {
            return reject(tagged("Private or reserved addresses cannot be checked", "BLOCKED_ADDRESS"));
        }
        resolve(addresses);
    });
});

/**
 * A `lookup` function for http.request/https.request. The socket connects to
 * exactly the addresses validated here, so a hostname cannot resolve to a
 * public address for the check and a private one for the connection (DNS
 * rebinding).
 */
const createGuardedLookup = (lookup = dns.lookup) => (hostname, options, callback) => {
    const done = typeof options === "function" ? options : callback;
    const wantsAll = typeof options === "object" && options !== null && options.all === true;

    resolvePublicAddresses(hostname, lookup).then(
        addresses => {
            if (wantsAll) return done(null, addresses);
            return done(null, addresses[0].address, addresses[0].family);
        },
        error => done(error)
    );
};

module.exports = {
    isPublicAddress,
    parseTargetUrl,
    resolvePublicAddresses,
    createGuardedLookup,
    ALLOWED_PORTS
};
