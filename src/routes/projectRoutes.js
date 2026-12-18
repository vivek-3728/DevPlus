// All paths below are relative to /api/projects, where the server mounts this router.
const express = require("express");
const router = express.Router();
const projectController = require("../controllers/projectController");
const siteController = require("../controllers/siteController");
const agentController = require("../controllers/agentController");
const verificationController = require("../controllers/verificationController");
const authenticate = require("../middleware/authenticate");
const authorizeRoles = require("../middleware/authorizeRoles");

// Every project endpoint requires a verified JWT and a recognized application
// role. Ownership checks for individual rows live in the service layer.
router.use(authenticate, authorizeRoles("user", "admin"));

router.get("/", projectController.getProjects); // Read the ordered project list.
router.get("/overview", siteController.getOverview); // Dashboard: every site with its newest checkup.
router.get("/:id", projectController.getProjectById); // Read one project.
router.post("/", projectController.createProject); // Create; the database assigns an ID.
router.post("/:id/analytics-jobs", projectController.createAnalyticsSnapshotJob);
router.put("/:id/site", siteController.setSite); // Set the website address to monitor.
router.get("/:id/site", siteController.getSite);
router.get("/:id/verification", verificationController.getVerification); // How to prove you own the site.
router.post("/:id/verification", verificationController.verify); // Look for the proof now.
router.put("/:id/status-page", verificationController.setStatusPage); // Publish or unpublish.
router.put("/:id/monitoring", siteController.setMonitoring); // Automatic checks and alert webhook.
router.post("/:id/monitoring/test", siteController.sendTestAlert);
router.get("/:id/stats", siteController.getStats); // Uptime and incidents.
router.get("/:id/agent", agentController.getAgent); // SDK data: health, errors, keys.
router.post("/:id/keys", agentController.createKey); // The key is shown once, in this response.
router.get("/:id/keys", agentController.listKeys);
router.delete("/:id/keys/:keyId", agentController.revokeKey);
router.delete("/:id/agent/errors/:errorId", agentController.deleteError);
router.post("/:id/checks", siteController.runCheckup); // Run a checkup now.
router.get("/:id/checks/latest", siteController.getLatestCheckup);
router.get("/:id/checks", siteController.listCheckups); // Checkup history, newest first.
router.put("/:id", projectController.updateProject); // Replace name and environment.
router.delete("/:id", projectController.deleteProject); // Delete one project.

module.exports = router;
