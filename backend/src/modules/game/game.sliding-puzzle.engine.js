"use strict";

const { createGameSeed } = require("./game.engine.crypto");
const {
  generateSlidingPuzzle,
  verifySlidingPuzzle,
} = require("./engines/slidingPuzzleEngine");
const { validateGeneratedPuzzle } = require("./game.engine.validator");

const VERSION = 1;

function generatePuzzle({ seed = createGameSeed(), version = VERSION, difficulty = "medium" } = {}) {
  const generated = generateSlidingPuzzle({ seed, difficulty });

  const puzzleData = {
    puzzle: {
      type: "sliding-puzzle",
      n: generated.n,
      difficulty: generated.difficulty || difficulty,
      tiles: generated.tiles,
    },
    solution: generated.goal,
    seed: String(seed),
    version,
  };

  return validateGeneratedPuzzle(puzzleData);
}

function verifySolution({ puzzle, candidateSolution }) {
  if (!puzzle || typeof puzzle !== "object") {
    return {
      valid: false,
      reason: "INVALID_PUZZLE",
      error: "Puzzle payload is required",
    };
  }

  const result = verifySlidingPuzzle(candidateSolution, puzzle);
  return {
    valid: Boolean(result.valid),
    reason: result.valid ? null : result.error || "PUZZLE_NOT_SOLVED",
    error: result.error || null,
  };
}

function calculateScore({ verification, startedAt, submittedAt }) {
  if (!verification || typeof verification.valid !== "boolean") {
    throw new TypeError("Invalid game verification result");
  }

  const start = new Date(startedAt).getTime();
  const submitted = new Date(submittedAt).getTime();

  if (!Number.isFinite(start) || !Number.isFinite(submitted) || submitted < start) {
    throw new Error("Invalid game elapsed time");
  }

  const elapsedMs = submitted - start;
  let score = 0;
  if (verification.valid) {
    const maxTimeMs = 4 * 60 * 1000;
    const timeRatio = Math.min(Math.max(elapsedMs / maxTimeMs, 0), 1);
    const speedBonus = Math.round(30 * (1 - timeRatio));
    score = 70 + speedBonus;
  }

  return {
    score,
    metrics: {
      completed: verification.valid,
      elapsedMs,
    },
  };
}

module.exports = Object.freeze({
  code: "SLIDING_PUZZLE",
  slug: "sliding-puzzle",
  version: VERSION,

  generatePuzzle,
  verifySolution,
  calculateScore,
});
