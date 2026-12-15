"use strict";

const EMPTY = 0;
const X2 = -1;

const DIFFICULTY_SPECS = Object.freeze({
  easy: { size: 3, targetTotal: 32, targetTiles: 9, wildcards: 0 },
  medium: { size: 4, targetTotal: 64, targetTiles: 16, wildcards: 0 },
  hard: { size: 5, targetTotal: 128, targetTiles: 25, wildcards: 1 },
  expert: { size: 6, targetTotal: 256, targetTiles: 36, wildcards: 1 },
});

function mulberry32(seed) {
  let state = Number(seed) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function getNeighbors(index, size) {
  const r = Math.floor(index / size);
  const c = index % size;
  const out = [];
  if (r > 0) out.push(index - size);
  if (r < size - 1) out.push(index + size);
  if (c > 0) out.push(index - 1);
  if (c < size - 1) out.push(index + 1);
  return out;
}

function isWildcard(value) {
  return Number.isInteger(value) && value < 0;
}

function canMerge(a, b) {
  if (a === EMPTY || b === EMPTY) return false;
  if (isWildcard(a) && isWildcard(b)) return false;
  if (isWildcard(a) || isWildcard(b)) return true;
  return a === b;
}

function getMergedValue(sourceVal, targetVal) {
  if (sourceVal === X2) return targetVal * 2;
  if (targetVal === X2) return sourceVal * 2;
  if (sourceVal <= -2) return targetVal + (Math.abs(sourceVal) - 1);
  if (targetVal <= -2) return sourceVal + (Math.abs(targetVal) - 1);
  return sourceVal + targetVal;
}

function isValidMove(board, from, to, size) {
  if (!Array.isArray(board)) return false;
  if (from === to || from < 0 || to < 0 || from >= board.length || to >= board.length) {
    return false;
  }
  if (board[from] === EMPTY || board[to] === EMPTY) return false;
  return getNeighbors(from, size).includes(to) && canMerge(board[from], board[to]);
}

function applyMove(board, from, to) {
  const next = board.slice();
  next[to] = getMergedValue(board[from], board[to]);
  next[from] = EMPTY;
  return next;
}

function getTilesLeft(board) {
  return board.filter((v) => v !== EMPTY).length;
}

function generateSumMergePuzzle({
  seed = Date.now(),
  difficulty = "medium",
  size: customSize,
} = {}) {
  const diffKey = String(difficulty || "medium").toLowerCase();
  const spec = DIFFICULTY_SPECS[diffKey] || DIFFICULTY_SPECS.medium;
  const size = Number(customSize) || spec.size;
  const totalCells = size * size;
  const targetTiles = Math.min(totalCells, spec.targetTiles);
  const targetTotal = spec.targetTotal;
  const wildcards = spec.wildcards;

  for (let attempt = 0; attempt < 120; attempt++) {
    const rng = mulberry32((Number(seed) >>> 0) + attempt * 1013);
    const board = new Array(totalCells).fill(EMPTY);
    board[Math.floor(rng() * totalCells)] = targetTotal;

    const reverseSteps = [];
    let currentTiles = 1;
    let wildcardsPlaced = 0;
    let stuck = false;

    while (currentTiles < targetTiles) {
      let highestSplittable = 0;
      for (let i = 0; i < totalCells; i++) {
        const v = board[i];
        if (v < 2 || v % 2 !== 0) continue;
        if (getNeighbors(i, size).some((n) => board[n] === EMPTY) && v > highestSplittable) {
          highestSplittable = v;
        }
      }
      if (highestSplittable === 0) {
        stuck = true;
        break;
      }

      const topTier = [];
      const allCand = [];
      for (let i = 0; i < totalCells; i++) {
        const v = board[i];
        if (v < 2 || v % 2 !== 0) continue;
        for (const n of getNeighbors(i, size)) {
          if (board[n] !== EMPTY) continue;
          allCand.push([i, n]);
          if (v >= Math.max(4, highestSplittable * 0.5)) {
            topTier.push([i, n]);
          }
        }
      }
      const candidates = topTier.length > 0 ? topTier : allCand;
      if (candidates.length === 0) {
        stuck = true;
        break;
      }

      const [cellIdx, neighborIdx] = candidates[Math.floor(rng() * candidates.length)];
      const val = board[cellIdx];
      const useWildcard =
        wildcardsPlaced < wildcards &&
        val >= 4 &&
        (targetTiles - currentTiles <= wildcards - wildcardsPlaced || rng() < 0.28);

      board[cellIdx] = val / 2;
      board[neighborIdx] = useWildcard ? X2 : val / 2;
      if (useWildcard) wildcardsPlaced += 1;
      currentTiles += 1;
      reverseSteps.push([neighborIdx, cellIdx]);
    }

    if (!stuck) {
      return {
        type: "sum-merge",
        difficulty: diffKey,
        size,
        targetTotal,
        board,
        solution: reverseSteps.reverse(),
        seed: String(seed),
      };
    }
  }

  return {
    type: "sum-merge",
    difficulty: "easy",
    size: 3,
    targetTotal: 32,
    board: [2, 2, 4, 2, 2, 4, 4, 4, 8],
    solution: [
      [3, 4], [0, 1], [1, 2], [4, 5], [6, 7], [7, 8], [2, 5], [5, 8],
    ],
    seed: String(seed),
  };
}

function verifySumMerge(candidateSolution, puzzleData) {
  if (!puzzleData || !Array.isArray(puzzleData.board)) {
    return { valid: false, error: "INVALID_PUZZLE" };
  }
  const size = Number(puzzleData.size || 3);
  const initialBoard = puzzleData.board;
  const moves = Array.isArray(candidateSolution)
    ? candidateSolution
    : Array.isArray(candidateSolution?.moves)
    ? candidateSolution.moves
    : null;

  if (!moves) {
    return { valid: false, error: "INVALID_CANDIDATE_SOLUTION" };
  }

  const initialTiles = getTilesLeft(initialBoard);
  if (moves.length !== initialTiles - 1) {
    return { valid: false, error: "INVALID_MOVE_COUNT" };
  }

  let board = initialBoard.slice();
  for (const move of moves) {
    if (!Array.isArray(move) || move.length !== 2) {
      return { valid: false, error: "INVALID_MOVE_FORMAT" };
    }
    const from = Number(move[0]);
    const to = Number(move[1]);
    if (!Number.isInteger(from) || !Number.isInteger(to) || !isValidMove(board, from, to, size)) {
      return { valid: false, error: "ILLEGAL_MERGE" };
    }
    board = applyMove(board, from, to);
  }

  if (getTilesLeft(board) !== 1) {
    return { valid: false, error: "BOARD_NOT_CLEARED" };
  }

  const remaining = board.find((v) => v !== EMPTY);
  if (puzzleData.targetTotal !== undefined && Number(remaining) !== Number(puzzleData.targetTotal)) {
    return { valid: false, error: "TARGET_MISMATCH" };
  }

  return { valid: true, error: null, finalValue: remaining };
}

module.exports = {
  EMPTY,
  X2,
  generateSumMergePuzzle,
  verifySumMerge,
};
