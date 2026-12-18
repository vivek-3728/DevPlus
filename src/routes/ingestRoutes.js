// Mounted at /api/ingest. Used by the DevPulse SDK, not by browsers.
const express = require("express");
const router = express.Router();
const authenticateApiKey = require("../middleware/authenticateApiKey");
const agentController = require("../controllers/agentController");
const { createIngestIpLimiter, createIngestKeyLimiter } = require("../middleware/security");

// Per-address first (cheap, protects the key lookup), then per-key.
router.use(createIngestIpLimiter());
router.post("/", authenticateApiKey, createIngestKeyLimiter(), agentController.ingest);

module.exports = router;
