const agentService = require("../services/agentService");
const { publishAgentUpdate } = require("../realtime/projectEvents");

// Express 5 forwards rejected async handlers to the central error handler.
const createKey = async (req, res) => {
    const { key, record } = await agentService.createKey(req.params.id, req.body, req.user);
    res.status(201).json({ key, ...record });
};
const listKeys = async (req, res) => res.json(await agentService.listKeys(req.params.id, req.user));
const revokeKey = async (req, res) => res.json(await agentService.revokeKey(req.params.id, req.params.keyId, req.user));
const getAgent = async (req, res) => res.json(await agentService.getAgent(req.params.id, req.user));
const deleteError = async (req, res) => {
    await agentService.deleteError(req.params.id, req.params.errorId, req.user);
    res.status(204).end();
};

// SDK entry point: authenticated by API key, not by login.
const ingest = async (req, res) => {
    const result = await agentService.ingest(req.ingest, req.body);
    publishAgentUpdate(req, { id: req.ingest.projectId, owner_id: req.ingest.ownerId }, result);
    res.status(202).json({ accepted: result.accepted, rejected: result.rejected });
};

module.exports = { createKey, listKeys, revokeKey, getAgent, deleteError, ingest };
