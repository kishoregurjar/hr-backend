"use strict";

const DIR = Object.freeze({ N: 1, E: 2, S: 4, W: 8 });
const ALL_DIRS = [DIR.N, DIR.E, DIR.S, DIR.W];
const MOVABLE_PIPE_MASKS = [
  DIR.N | DIR.S,
  DIR.E | DIR.W,
  DIR.N | DIR.E,
  DIR.E | DIR.S,
  DIR.S | DIR.W,
  DIR.W | DIR.N,
];

const OPPOSITE_DIR = {
  [DIR.N]: DIR.S,
  [DIR.E]: DIR.W,
  [DIR.S]: DIR.N,
  [DIR.W]: DIR.E,
};

const NEIGHBOUR_OFFSETS = {
  [DIR.N]: { dr: -1, dc: 0 },
  [DIR.E]: { dr: 0, dc: 1 },
  [DIR.S]: { dr: 1, dc: 0 },
  [DIR.W]: { dr: 0, dc: -1 },
};

function mulberry32(seed) {
  let state = Number(seed) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWithRng(items, rng) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function directionsFromMask(mask) {
  return ALL_DIRS.filter((d) => (mask & d) !== 0);
}

function otherDirection(mask, incomingDir) {
  const dirs = directionsFromMask(mask);
  if (dirs.length !== 2) return 0;
  if (dirs[0] === incomingDir) return dirs[1];
  if (dirs[1] === incomingDir) return dirs[0];
  return 0;
}

function directionBetween(r1, c1, r2, c2) {
  const dr = r2 - r1;
  const dc = c2 - c1;
  if (dr === -1 && dc === 0) return DIR.N;
  if (dr === 0 && dc === 1) return DIR.E;
  if (dr === 1 && dc === 0) return DIR.S;
  if (dr === 0 && dc === -1) return DIR.W;
  return 0;
}

function stepFromMask(row, col, mask) {
  const offset = NEIGHBOUR_OFFSETS[mask];
  if (!offset) return null;
  return { row: row + offset.dr, col: col + offset.dc };
}

function validatePipePath(grid, gridSize) {
  if (!Array.isArray(grid) || !Number.isInteger(gridSize) || gridSize <= 0) {
    return { solved: false, pathCells: [], reason: "INVALID_BOARD" };
  }
  if (grid.length !== gridSize * gridSize) {
    return { solved: false, pathCells: [], reason: "INVALID_BOARD_SIZE" };
  }

  const startIndex = grid.findIndex((t) => t && t.kind === "start");
  if (startIndex === -1) {
    return { solved: false, pathCells: [], reason: "MISSING_START" };
  }

  const startDirs = directionsFromMask(grid[startIndex].mask);
  if (startDirs.length !== 1) {
    return { solved: false, pathCells: [], reason: "INVALID_START_MASK" };
  }

  const visited = new Set([startIndex]);
  const pathCells = [startIndex];
  let r = Math.floor(startIndex / gridSize);
  let c = startIndex % gridSize;
  let outgoingDir = startDirs[0];

  for (let step = 0; step <= grid.length; step++) {
    const nextCoords = stepFromMask(r, c, outgoingDir);
    if (!nextCoords) return { solved: false, pathCells, reason: "INVALID_DIRECTION" };

    const { row: nr, col: nc } = nextCoords;
    if (nr < 0 || nr >= gridSize || nc < 0 || nc >= gridSize) {
      return { solved: false, pathCells, reason: "OUT_OF_BOUNDS" };
    }

    const nextIndex = nr * gridSize + nc;
    if (visited.has(nextIndex)) {
      return { solved: false, pathCells, reason: "LOOP_DETECTED" };
    }

    const nextTile = grid[nextIndex];
    if (!nextTile || nextTile.kind === "empty" || !nextTile.mask) {
      return { solved: false, pathCells, reason: "HIT_EMPTY_TILE" };
    }

    const incomingDir = OPPOSITE_DIR[outgoingDir];
    if ((nextTile.mask & incomingDir) === 0) {
      return { solved: false, pathCells, reason: "MISMATCHED_OPENING" };
    }

    visited.add(nextIndex);
    pathCells.push(nextIndex);

    if (nextTile.kind === "end") {
      const endDirs = directionsFromMask(nextTile.mask);
      if (endDirs.length === 1 && endDirs[0] === incomingDir) {
        return { solved: true, pathCells, reason: "CONNECTED" };
      }
      return { solved: false, pathCells, reason: "INVALID_END_MASK" };
    }

    const nextOutgoingDir = otherDirection(nextTile.mask, incomingDir);
    if (!nextOutgoingDir) {
      return { solved: false, pathCells, reason: "DEAD_END_TILE" };
    }

    r = nr;
    c = nc;
    outgoingDir = nextOutgoingDir;
  }

  return { solved: false, pathCells, reason: "STEP_LIMIT_EXCEEDED" };
}

function generatePipePuzzle({ seed = Date.now(), difficulty = "medium", gridSize: customSize } = {}) {
  const diff = String(difficulty || "medium").toLowerCase();
  const gridSize = Number(customSize) || (diff === "easy" ? 5 : diff === "hard" ? 7 : 6);
  const emptyRatio = diff === "easy" ? 0.35 : diff === "hard" ? 0.08 : 0.15;
  const minPathLength = Math.min(gridSize * gridSize - 2, diff === "easy" ? 7 : diff === "hard" ? 16 : 11);

  const numericSeed =
    typeof seed === "number"
      ? seed
      : Array.from(String(seed)).reduce((acc, ch) => ((acc * 31 + ch.charCodeAt(0)) >>> 0), 2166136261);

  const rng = mulberry32(numericSeed);

  const startRow = 0;
  const startCol = gridSize - 1;
  const startMask = DIR.W;
  const endRow = gridSize - 1;
  const endCol = 0;
  const endMask = DIR.E;
  const startIndex = startRow * gridSize + startCol;
  const endIndex = endRow * gridSize + endCol;
  const firstIndex = startRow * gridSize + (startCol - 1);
  const preEndIndex = endRow * gridSize + (endCol + 1);

  let path = null;
  const visited = new Set([startIndex, firstIndex]);
  const stack = [startIndex, firstIndex];
  let nodes = 0;

  function dfs(idx) {
    if (nodes++ > 4000) return false;
    if (idx === preEndIndex) {
      if (stack.length + 1 >= minPathLength) {
        stack.push(endIndex);
        return true;
      }
      return false;
    }
    const r = Math.floor(idx / gridSize);
    const c = idx % gridSize;
    for (const dir of shuffleWithRng(ALL_DIRS, rng)) {
      const next = stepFromMask(r, c, dir);
      if (!next || next.row < 0 || next.row >= gridSize || next.col < 0 || next.col >= gridSize) continue;
      const nIdx = next.row * gridSize + next.col;
      if (nIdx === endIndex || visited.has(nIdx)) continue;
      if (nIdx === preEndIndex && stack.length + 2 < minPathLength) continue;
      visited.add(nIdx);
      stack.push(nIdx);
      if (dfs(nIdx)) return true;
      stack.pop();
      visited.delete(nIdx);
    }
    return false;
  }

  if (dfs(firstIndex)) {
    path = [...stack];
  } else {
    path = [startIndex];
    let r = 0;
    let c = startCol - 1;
    path.push(r * gridSize + c);
    while (c > 1) {
      c -= 1;
      path.push(r * gridSize + c);
    }
    while (r < endRow) {
      r += 1;
      path.push(r * gridSize + c);
    }
    path.push(endIndex);
  }

  const totalCells = gridSize * gridSize;
  const solvedGrid = new Array(totalCells).fill(null);
  solvedGrid[startIndex] = { id: `tile-${numericSeed}-start`, mask: startMask, kind: "start", fixed: true };
  solvedGrid[endIndex] = { id: `tile-${numericSeed}-end`, mask: endMask, kind: "end", fixed: true };

  for (let i = 1; i < path.length - 1; i++) {
    const prevIdx = path[i - 1];
    const currIdx = path[i];
    const nextIdx = path[i + 1];
    const entryDir = directionBetween(Math.floor(currIdx / gridSize), currIdx % gridSize, Math.floor(prevIdx / gridSize), prevIdx % gridSize);
    const exitDir = directionBetween(Math.floor(currIdx / gridSize), currIdx % gridSize, Math.floor(nextIdx / gridSize), nextIdx % gridSize);
    solvedGrid[currIdx] = { id: `tile-${numericSeed}-p-${currIdx}`, mask: entryDir | exitDir, kind: "pipe", fixed: false };
  }

  const remaining = [];
  for (let i = 0; i < totalCells; i++) {
    if (!solvedGrid[i]) remaining.push(i);
  }
  const shuffledRemaining = shuffleWithRng(remaining, rng);
  const emptyCount = Math.round(shuffledRemaining.length * emptyRatio);
  for (let i = 0; i < shuffledRemaining.length; i++) {
    const idx = shuffledRemaining[i];
    if (i < emptyCount) {
      solvedGrid[idx] = { id: `tile-${numericSeed}-e-${idx}`, mask: 0, kind: "empty", fixed: true };
    } else {
      const randomMask = MOVABLE_PIPE_MASKS[Math.floor(rng() * MOVABLE_PIPE_MASKS.length)];
      solvedGrid[idx] = { id: `tile-${numericSeed}-d-${idx}`, mask: randomMask, kind: "pipe", fixed: false };
    }
  }

  const movableIndices = solvedGrid.map((t, i) => (!t.fixed ? i : -1)).filter((i) => i !== -1);
  let grid = [...solvedGrid];
  for (let attempt = 0; attempt < 20; attempt++) {
    const shuffled = shuffleWithRng(movableIndices.map((i) => solvedGrid[i]), rng);
    const candidate = [...solvedGrid];
    for (let i = 0; i < movableIndices.length; i++) {
      candidate[movableIndices[i]] = shuffled[i];
    }
    if (!validatePipePath(candidate, gridSize).solved) {
      grid = candidate;
      break;
    }
  }

  return {
    type: "pipe-puzzle",
    gridSize,
    difficulty: diff,
    grid,
    solution: solvedGrid,
  };
}

function verifyPipePuzzle(candidateSolution, puzzleData) {
  const grid = Array.isArray(candidateSolution?.grid)
    ? candidateSolution.grid
    : Array.isArray(candidateSolution)
    ? candidateSolution
    : null;
  const gridSize = Number(puzzleData?.gridSize || Math.sqrt(grid?.length || 0));

  if (!grid || !Number.isInteger(gridSize) || grid.length !== gridSize * gridSize) {
    return { valid: false, error: "Invalid Pipe Puzzle grid submission" };
  }

  const result = validatePipePath(grid, gridSize);
  return {
    valid: Boolean(result.solved),
    error: result.solved ? null : result.reason,
    pathCells: result.pathCells,
  };
}

module.exports = {
  generatePipePuzzle,
  verifyPipePuzzle,
  validatePipePath,
};
