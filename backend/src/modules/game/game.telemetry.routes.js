"use strict";

const express = require("express");
const router = express.Router();
const { gameAuthGuard } = require("./game.auth.middleware");
const controller = require("./game.telemetry.controller");

router.post(
  "/candidate-assessments/:candidateAssessmentId/games/attempts/:attemptId/telemetry",
  gameAuthGuard,
  controller.recordTelemetry
);

module.exports = router;
