// Mounted at /api/status. No login: this is what visitors of a status page read.
const express = require("express");
const router = express.Router();
const controller = require("../controllers/verificationController");

router.get("/:slug", controller.getPublicStatus);

module.exports = router;
