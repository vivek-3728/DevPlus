const AppError = require("../errors/Apperror");
const agentService = require("../services/agentService");

// SDK requests carry a project API key instead of a user's login token.
// Accepted as "Authorization: Bearer dp_live_..." or "X-DevPulse-Key: dp_live_...".
const readKey = (req) => {
    const header = req.headers.authorization;
    if (typeof header === "string" && header.startsWith("Bearer ")) return header.slice(7).trim();
    const custom = req.headers["x-devpulse-key"];
    return typeof custom === "string" ? custom.trim() : "";
};

const authenticateApiKey = async (req, res, next) => {
    try {
        const identity = await agentService.authenticateKey(readKey(req));
        // One message for every failure, so a caller cannot learn whether a key
        // existed, was revoked, or was malformed.
        if (!identity) throw new AppError("Invalid API key", 401);
        req.ingest = identity;
        next();
    } catch (error) {
        next(error);
    }
};

module.exports = authenticateApiKey;
