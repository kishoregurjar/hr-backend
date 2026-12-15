"use strict";

function mulberry32(seed) {
  let state = Number(seed) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function goal(n) {
  const total = n * n;
  const board = new Array(total);
  for (let i = 0; i < total - 1; i++) {
    board[i] = i + 1;
  }
  board[total - 1] = 0;
  return board;
}

function isSolved(tiles) {
  if (!Array.isArray(tiles) || tiles.length === 0) return false;
  for (let i = 0; i < tiles.length - 1; i++) {
    if (tiles[i] !== i + 1) return false;
  }
  return tiles[tiles.length - 1] === 0;
}

function inversions(tiles) {
  let count = 0;
  for (let i = 0; i < tiles.length; i++) {
    const a = tiles[i];
    if (a === 0) continue;
    for (let j = i + 1; j < tiles.length; j++) {
      const b = tiles[j];
      if (b !== 0 && a > b) count += 1;
    }
  }
  return count;
}

function isValidPermutation(tiles, n) {
  if (!Array.isArray(tiles) || !Number.isInteger(n) || n < 2) return false;
  const total = n * n;
  if (tiles.length !== total) return false;
  const seen = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    const v = tiles[i];
    if (!Number.isInteger(v) || v < 0 || v >= total || seen[v]) return false;
    seen[v] = 1;
  }
  return true;
}

function isSolvable(tiles, n) {
  if (!isValidPermutation(tiles, n)) return false;
  const inv = inversions(tiles);
  if (n % 2 === 1) return inv % 2 === 0;
  const blankIdx = tiles.indexOf(0);
  const blankRowFromBottom = n - Math.floor(blankIdx / n);
  return (inv + blankRowFromBottom) % 2 === 1;
}

function slide(tiles, n, i) {
  if (!Array.isArray(tiles) || !Number.isInteger(i) || i < 0 || i >= tiles.length) {
    return null;
  }
  const blankIdx = tiles.indexOf(0);
  if (blankIdx === -1 || i === blankIdx) return null;

  const clickRow = Math.floor(i / n);
  const clickCol = i % n;
  const blankRow = Math.floor(blankIdx / n);
  const blankCol = blankIdx % n;
  if (clickRow !== blankRow && clickCol !== blankCol) return null;

  const next = tiles.slice();
  if (clickRow === blankRow) {
    const step = clickCol < blankCol ? -1 : 1;
    for (let c = blankCol; c !== clickCol; c += step) {
      next[blankRow * n + c] = next[blankRow * n + (c + step)];
    }
  } else {
    const step = clickRow < blankRow ? -1 : 1;
    for (let r = blankRow; r !== clickRow; r += step) {
      next[r * n + blankCol] = next[(r + step) * n + blankCol];
    }
  }
  next[i] = 0;
  return next;
}

function generateSlidingPuzzle({
  seed = Date.now(),
  difficulty = "easy",
  n: customN,
} = {}) {
  const diffKey = String(difficulty || "easy").toLowerCase();
  const n = Number(customN) || (diffKey === "hard" ? 5 : diffKey === "medium" ? 4 : 3);
  const rng = mulberry32(Number(seed) >>> 0);

  for (let attempt = 0; attempt < 25; attempt++) {
    const arr = goal(n);
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    if (!isSolvable(arr, n)) {
      const idx1 = arr[0] !== 0 ? 0 : 1;
      const idx2 = arr[1] !== 0 && idx1 !== 1 ? 1 : 2;
      [arr[idx1], arr[idx2]] = [arr[idx2], arr[idx1]];
    }
    if (!isSolved(arr) && isSolvable(arr, n)) {
      return {
        type: "sliding-puzzle",
        difficulty: diffKey,
        n,
        tiles: arr,
        goal: goal(n),
        seed: String(seed),
      };
    }
  }

  const fb = goal(n);
  const b = fb.length - 1;
  return {
    type: "sliding-puzzle",
    difficulty: diffKey,
    n,
    tiles: slide(slide(fb, n, b - 1), n, b - 1 - n),
    goal: goal(n),
    seed: String(seed),
  };
}

function verifySlidingPuzzle(candidateSolution, puzzleData) {
  if (!puzzleData || !Array.isArray(puzzleData.tiles)) {
    return { valid: false, error: "INVALID_PUZZLE" };
  }
  const n = Number(puzzleData.n || 3);

  // Supports verifying either a replay array of clicked indexes or a final solved tiles board
  if (Array.isArray(candidateSolution?.moves)) {
    let board = puzzleData.tiles.slice();
    for (const clickIdx of candidateSolution.moves) {
      const next = slide(board, n, Number(clickIdx));
      if (!next) return { valid: false, error: "ILLEGAL_SLIDE" };
      board = next;
    }
    return isSolved(board)
      ? { valid: true, error: null }
      : { valid: false, error: "PUZZLE_NOT_SOLVED" };
  }

  const finalBoard = Array.isArray(candidateSolution)
    ? candidateSolution
    : candidateSolution?.tiles;
  if (!isValidPermutation(finalBoard, n)) {
    return { valid: false, error: "INVALID_CANDIDATE_SOLUTION" };
  }
  return isSolved(finalBoard)
    ? { valid: true, error: null }
    : { valid: false, error: "PUZZLE_NOT_SOLVED" };
}

module.exports = {
  goal,
  isSolved,
  inversions,
  isSolvable,
  slide,
  generateSlidingPuzzle,
  verifySlidingPuzzle,
};
