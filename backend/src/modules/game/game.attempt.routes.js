"use strict";

const express = require("express");
const router = express.Router();
const { gameAuthGuard } = require("./game.auth.middleware");
const controller = require("./game.attempt.controller");

router.post(
  "/candidate-assessments/:candidateAssessmentId/games/:slug/start",
  gameAuthGuard,
  controller.startGame
);

router.post(
  "/candidate-assessments/:candidateAssessmentId/games/attempts/:attemptId/submit",
  gameAuthGuard,
  controller.submitGame
);

module.exports = router;
