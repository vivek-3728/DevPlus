const siteCheckService = require("../services/siteCheckService");
const { publishSiteCheck } = require("../realtime/projectEvents");

// Express 5 forwards rejected async handlers to the central error handler.
const setSite = async (req, res) => {
    const { site } = await siteCheckService.setSiteUrl(req.params.id, req.body?.url, req.user);
    res.json(site);
};

const getSite = async (req, res) => {
    res.json(await siteCheckService.getSiteUrl(req.params.id, req.user));
};

const runCheckup = async (req, res) => {
    const { project, check } = await siteCheckService.runCheckup(req.params.id, req.user);
    // The checkup is already saved; a failed live notification must not matter.
    publishSiteCheck(req, project, check);
    res.status(201).json(check);
};

const listCheckups = async (req, res) => {
    res.json(await siteCheckService.listCheckups(req.params.id, req.query, req.user));
};

const getLatestCheckup = async (req, res) => {
    res.json(await siteCheckService.getLatestCheckup(req.params.id, req.user));
};

const getOverview = async (req, res) => {
    res.json(await siteCheckService.getOverview(req.user));
};

const setMonitoring = async (req, res) => {
    res.json(await siteCheckService.setMonitoring(req.params.id, req.body, req.user));
};

const sendTestAlert = async (req, res) => {
    res.json(await siteCheckService.sendTestAlert(req.params.id, req.user));
};

const getStats = async (req, res) => {
    res.json(await siteCheckService.getStats(req.params.id, req.user));
};

module.exports = { setMonitoring, sendTestAlert, getStats, getOverview, setSite, getSite, runCheckup, listCheckups, getLatestCheckup };
