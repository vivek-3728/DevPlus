// Run at build time by the static host: writes public/config.js from
// DEVPULSE_API_ORIGIN, the address of the API (for example https://devpulse.onrender.com).
const fs = require("node:fs");
const path = require("node:path");

const raw = (process.env.DEVPULSE_API_ORIGIN || "").trim();
if (!raw) {
    console.error("DEVPULSE_API_ORIGIN is not set. Set it to your API address, such as https://devpulse.onrender.com");
    process.exit(1);
}

let origin;
try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.hostname !== "localhost") throw new Error("not https");
    if (url.pathname !== "/" || url.search || url.hash || url.username) throw new Error("not an origin");
    origin = url.origin;
} catch {
    console.error("DEVPULSE_API_ORIGIN must be an https address with no path, such as https://devpulse.onrender.com");
    process.exit(1);
}

const target = path.join(__dirname, "..", "public", "config.js");
fs.writeFileSync(target, `window.DEVPULSE = ${JSON.stringify({ apiOrigin: origin })};\n`);
console.log(`Wrote ${target} for ${origin}`);
