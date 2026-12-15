"use strict";

const { createGameSeed } = require("./game.engine.crypto");
const { generateSumMergePuzzle, verifySumMerge } = require("./engines/sumMergeEngine");
const { validateGeneratedPuzzle } = require("./game.engine.validator");

const VERSION = 1;

function generatePuzzle({ seed = createGameSeed(), version = VERSION, difficulty = "medium" } = {}) {
  const generated = generateSumMergePuzzle({ seed, difficulty });

  const puzzleData = {
    puzzle: {
      type: "sum-merge",
      size: generated.size,
      difficulty: generated.difficulty || difficulty,
      targetTotal: generated.targetTotal,
      board: generated.board,
    },
    solution: generated.solution,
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

  const result = verifySumMerge(candidateSolution, puzzle);
  return {
    valid: Boolean(result.valid),
    reason: result.valid ? null : result.error || "ILLEGAL_MERGE",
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
  code: "SUM_MERGE",
  slug: "sum-merge",
  version: VERSION,

  generatePuzzle,
  verifySolution,
  calculateScore,
});
