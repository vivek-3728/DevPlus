const service = require("../services/siteVerificationService");

const getVerification = async (req, res) => res.json(await service.getVerification(req.params.id, req.user));
const verify = async (req, res) => res.json(await service.verifyOwnership(req.params.id, req.user));
const setStatusPage = async (req, res) => res.json(await service.setStatusPage(req.params.id, req.body, req.user));

// Anyone can read a published status page, so it is cached briefly and kept out of search results.
const getPublicStatus = async (req, res) => {
    const status = await service.getPublicStatus(req.params.slug);
    res.set("Cache-Control", "public, max-age=30");
    res.set("X-Robots-Tag", "noindex");
    res.json(status);
};

module.exports = { getVerification, verify, setStatusPage, getPublicStatus };
