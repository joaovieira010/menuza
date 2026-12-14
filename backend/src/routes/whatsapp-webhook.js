const express = require("express");
const cloud = require("../services/whatsapp-cloud");
const queue = require("../services/whatsapp-queue");
const router = express.Router();

router.get("/", (req, res) => {
  const { verifyToken } = cloud.config();
  const challenge = req.query["hub.challenge"];
  if (
    !verifyToken ||
    req.query["hub.mode"] !== "subscribe" ||
    !cloud.same(req.query["hub.verify_token"], verifyToken) ||
    typeof challenge !== "string"
  )
    return res.sendStatus(403);
  res.type("text/plain").send(challenge);
});

router.post(
  "/",
  express.raw({ type: "application/json", limit: "512kb", inflate: false }),
  async (req, res) => {
    if (!cloud.verify(req.body, req.get("X-Hub-Signature-256")))
      return res.sendStatus(403);
    let payload;
    try {
      payload = JSON.parse(req.body.toString("utf8"));
    } catch {
      return res.sendStatus(400);
    }
    try {
      await queue.ingest(payload);
    } catch (error) {
      console.error(
        "whatsapp.webhook_persistence_failed",
        error.code || error.name,
      );
      return res.sendStatus(503);
    }
    queue.wake();
    res.sendStatus(200);
  },
);

module.exports = router;
