// Nonogram solver — written from first principles for make.fun
// nonogram-solver-01-run-20261202.
//
// Reads /input/<id>/puzzle.txt (or MAKEFUN_INPUT_DIR) for i001..i010 and
// writes /output/<id>/solution.txt (or MAKEFUN_OUTPUT_DIR): one line per
// row of '#' / '.' cells. Pure deterministic exact solver: DP line
// solving to a fixed point, then probing, then backtracking search.
// No clock, no randomness: the work budget is a deterministic count of
// line analyses, so two runs write byte-identical outputs.
//
// Cell values: 0 = unknown, 1 = filled, 2 = empty.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Deterministic work budget: number of line analyses (DP passes) allowed
// across the whole set. Sized from practice-set measurements so the full
// set finishes well inside the 60 s wall on one CPU: the six solvable
// practice instances need ~87,000 analyses (~4 s); the four 60-70-side
// instances need far more than any budget that fits the wall (the
// reference probing search did not solve i007 in ~20M analyses), so the
// remaining budget gives them a bounded attempt and then falls back fast.
const TOTAL_WORK_BUDGET = 350000;
const PER_PUZZLE_WORK_BUDGET = 150000;
const COUNT_CAP = 64; // placement counts above this are all "many"

let workUsed = 0; // line analyses performed so far (whole run)
let workBudgetHit = false;

// ---------------------------------------------------------------------------
// Puzzle parsing
// ---------------------------------------------------------------------------
function parsePuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(/\s+/).map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  const rows = [];
  const cols = [];
  for (let y = 0; y < height; y++) rows.push(clue(lines[1 + y]));
  for (let x = 0; x < width; x++) cols.push(clue(lines[1 + height + x]));
  return { width, height, rows, cols };
}

// ---------------------------------------------------------------------------
// Line analysis by dynamic programming over block states.
//
// A state is (j, r): j blocks fully placed-or-started so far, r cells of
// block j placed (r = 0 means "in the gap before block j", r = clue[j]
// means "block j just finished, next cell must be empty"). The terminal
// state is (k, 0) — all blocks placed — and (k-1, clue[k-1]) at the last
// cell is also a valid end (last block ends exactly at the line's end).
// Forward reachability, backward reachability and a capped placement
// count are computed; a cell is forced when only one value can appear in
// it in any placement consistent with the known cells.
// ---------------------------------------------------------------------------
function buildLineModel(clue) {
  const k = clue.length;
  const states = []; // [j, r]
  const idOf = new Map();
  for (let j = 0; j < k; j++) {
    for (let r = 0; r <= clue[j]; r++) {
      idOf.set(j * 256 + r, states.length);
      states.push([j, r]);
    }
  }
  idOf.set(k * 256 + 0, states.length);
  states.push([k, 0]);
  const S = states.length;
  // transitions[s] = array of { value: FILLED|EMPTY, next: state id }
  const transitions = states.map(([j, r]) => {
    const out = [];
    if (j === k) {
      out.push({ value: EMPTY, next: idOf.get(k * 256 + 0) });
      return out;
    }
    if (r === 0) {
      out.push({ value: EMPTY, next: idOf.get(j * 256 + 0) });
      out.push({ value: FILLED, next: idOf.get(j * 256 + 1) });
    } else if (r < clue[j]) {
      out.push({ value: FILLED, next: idOf.get(j * 256 + (r + 1)) });
    } else {
      out.push({ value: EMPTY, next: idOf.get((j + 1) * 256 + 0) });
    }
    return out;
  });
  const startId = idOf.get(0 * 256 + 0);
  const endIds = [idOf.get(k * 256 + 0)];
  if (k > 0) endIds.push(idOf.get((k - 1) * 256 + clue[k - 1]));
  // Flat transition tables (faster than objects in the hot DP loops):
  // state s has transCount[s] transitions; transition t of state s is
  // (transValue[s * 2 + t], transNext[s * 2 + t]).
  const transCount = new Uint8Array(S);
  const transValue = new Uint8Array(S * 2);
  const transNext = new Int32Array(S * 2);
  states.forEach(([j, r], s) => {
    const list = [];
    if (j === k) {
      list.push([EMPTY, idOf.get(k * 256 + 0)]);
    } else if (r === 0) {
      list.push([EMPTY, idOf.get(j * 256 + 0)]);
      list.push([FILLED, idOf.get(j * 256 + 1)]);
    } else if (r < clue[j]) {
      list.push([FILLED, idOf.get(j * 256 + (r + 1))]);
    } else {
      list.push([EMPTY, idOf.get((j + 1) * 256 + 0)]);
    }
    transCount[s] = list.length;
    list.forEach(([v, nx], t) => {
      transValue[s * 2 + t] = v;
      transNext[s * 2 + t] = nx;
    });
  });
  // Scratch buffers reused across calls (single-threaded, sequential use).
  // Sized for the longest line this model ever analyzes.
  const maxN = 128;
  const scratch = {
    F: new Uint8Array((maxN + 1) * S),
    B: new Uint8Array((maxN + 1) * S),
    C: new Float64Array((maxN + 1) * S),
    forced: new Int8Array(maxN),
  };
  return { k, S, transCount, transValue, transNext, startId, endIds, scratch };
}

// Analyze one line. `known` is an Int8Array of length n with UNKNOWN /
// FILLED / EMPTY. When `count` is true the capped placement count is also
// computed (needed only for the branch heuristic). Returns null on
// contradiction, else { forced: Int8Array (UNKNOWN where not forced),
// placements: number }.
function analyzeLine(model, known, count) {
  workUsed++;
  const n = known.length;
  const { S, transCount, transValue, transNext, startId, endIds, scratch } = model;
  const F = scratch.F;
  const B = scratch.B;
  const C = scratch.C;
  const stride = S;
  F.fill(0, 0, (n + 1) * S);
  B.fill(0, 0, (n + 1) * S);
  if (count) C.fill(0, 0, (n + 1) * S);
  F[startId] = 1;
  if (count) C[startId] = 1;
  for (let i = 0; i < n; i++) {
    const kv = known[i];
    const base = i * stride;
    const next = (i + 1) * stride;
    for (let s = 0; s < S; s++) {
      if (!F[base + s]) continue;
      const tc = transCount[s];
      const s2 = s * 2;
      for (let t = 0; t < tc; t++) {
        const v = transValue[s2 + t];
        if (kv !== UNKNOWN && kv !== v) continue;
        const nx = transNext[s2 + t];
        F[next + nx] = 1;
        if (count) {
          const c = C[base + s] + C[next + nx];
          C[next + nx] = c > COUNT_CAP ? COUNT_CAP : c;
        }
      }
    }
  }
  // No placement reaches a valid end state: contradiction (this also
  // catches a fully-known line that violates its clue).
  let anyEnd = false;
  for (const e of endIds) if (F[n * stride + e]) { anyEnd = true; break; }
  if (!anyEnd) return null;
  for (const e of endIds) B[n * stride + e] = 1;
  for (let i = n - 1; i >= 0; i--) {
    const kv = known[i];
    const base = i * stride;
    const next = (i + 1) * stride;
    for (let s = 0; s < S; s++) {
      let ok = 0;
      const tc = transCount[s];
      const s2 = s * 2;
      for (let t = 0; t < tc; t++) {
        const v = transValue[s2 + t];
        if (kv !== UNKNOWN && kv !== v) continue;
        if (B[next + transNext[s2 + t]]) { ok = 1; break; }
      }
      B[base + s] = ok;
    }
  }
  let placements = 0;
  if (count) {
    for (const e of endIds) {
      placements += C[n * stride + e];
      if (placements > COUNT_CAP) { placements = COUNT_CAP; break; }
    }
  }
  const forced = scratch.forced;
  for (let i = 0; i < n; i++) {
    const kv = known[i];
    if (kv !== UNKNOWN) { forced[i] = kv; continue; }
    let canFill = false;
    let canEmpty = false;
    const base = i * S;
    const next = (i + 1) * S;
    for (let s = 0; s < S; s++) {
      if (!F[base + s]) continue;
      const tc = transCount[s];
      const s2 = s * 2;
      for (let t = 0; t < tc; t++) {
        if (!B[next + transNext[s2 + t]]) continue;
        if (transValue[s2 + t] === FILLED) canFill = true; else canEmpty = true;
      }
      if (canFill && canEmpty) break;
    }
    if (!canFill && !canEmpty) return null;
    forced[i] = canFill && !canEmpty ? FILLED : (!canFill && canEmpty ? EMPTY : UNKNOWN);
  }
  return { forced, placements };
}

// ---------------------------------------------------------------------------
// Propagation to a fixed point, with a dirty-line queue.
// Returns 'solved' | 'stalled' | 'contradiction'. Mutates grid in place.
// ---------------------------------------------------------------------------
function propagate(grid, W, H, rowModels, colModels, rowClues, colClues, seed) {
  const rowDirty = new Uint8Array(H);
  const colDirty = new Uint8Array(W);
  const rowQueue = [];
  const colQueue = [];
  if (seed) {
    if (seed.row >= 0) { rowDirty[seed.row] = 1; rowQueue.push(seed.row); }
    if (seed.col >= 0) { colDirty[seed.col] = 1; colQueue.push(seed.col); }
  } else {
    rowDirty.fill(1);
    colDirty.fill(1);
    for (let y = 0; y < H; y++) rowQueue.push(y);
    for (let x = 0; x < W; x++) colQueue.push(x);
  }
  const lineBuf = new Int8Array(Math.max(W, H));
  let unknown = W * H;
  // Count unknowns once at entry (grid may be a search copy).
  for (let i = 0; i < W * H; i++) if (grid[i] !== UNKNOWN) unknown--;
  while (rowQueue.length > 0 || colQueue.length > 0) {
    if (workUsed >= TOTAL_WORK_BUDGET) { workBudgetHit = true; return 'stalled'; }
    while (rowQueue.length > 0) {
      const y = rowQueue.pop();
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      for (let x = 0; x < W; x++) lineBuf[x] = grid[y * W + x];
      const res = analyzeLine(rowModels[y], lineBuf.subarray(0, W));
      if (res === null) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (res.forced[x] !== UNKNOWN && grid[y * W + x] === UNKNOWN) {
          grid[y * W + x] = res.forced[x];
          unknown--;
          if (!colDirty[x]) { colDirty[x] = 1; colQueue.push(x); }
        }
      }
    }
    while (colQueue.length > 0) {
      const x = colQueue.pop();
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      for (let y = 0; y < H; y++) lineBuf[y] = grid[y * W + x];
      const res = analyzeLine(colModels[x], lineBuf.subarray(0, H));
      if (res === null) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (res.forced[y] !== UNKNOWN && grid[y * W + x] === UNKNOWN) {
          grid[y * W + x] = res.forced[y];
          unknown--;
          if (!rowDirty[y]) { rowDirty[y] = 1; rowQueue.push(y); }
        }
      }
    }
  }
  return unknown === 0 ? 'solved' : 'stalled';
}

function countUnknown(grid) {
  let n = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) n++;
  return n;
}

// Branch cell: the first unknown cell of the line (row or column) with
// the fewest unknown cells. Cheap to compute (no DP) and a good ordering:
// branching where the grid is already nearly decided prunes fastest.
// Returns the cell index, or -1 when nothing is unknown.
function branchCell(grid, W, H) {
  let best = -1;
  let bestCount = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) { bestCount = n; best = first; }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) { bestCount = n; best = first; }
  }
  return best;
}

// Probing: the grid is already at a propagation fixed point. Try every
// unknown cell both ways (each trial propagated from that cell only);
// a value that contradicts is ruled out, and cells both trials agree on
// are fixed. Repeats passes until a full pass moves nothing. Adopting a
// trial grid wholesale is safe: a trial starts from this grid plus one
// cell, so its fixed cells are a superset of this grid's.
// Returns 'solved' | 'stalled' | 'contradiction'.
function probe(grid, W, H, rowModels, colModels, rowClues, colClues) {
  for (let moved = true; moved;) {
    moved = false;
    for (let cell = 0; cell < W * H; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      if (workUsed >= TOTAL_WORK_BUDGET) { workBudgetHit = true; return 'stalled'; }
      const y = Math.floor(cell / W);
      const x = cell % W;
      const seed = { row: y, col: x };
      const gA = grid.slice();
      gA[cell] = FILLED;
      const stA = propagate(gA, W, H, rowModels, colModels, rowClues, colClues, seed);
      if (stA === 'solved') { grid.set(gA); return 'solved'; }
      const gB = grid.slice();
      gB[cell] = EMPTY;
      const stB = propagate(gB, W, H, rowModels, colModels, rowClues, colClues, seed);
      if (stB === 'solved' && stA === 'contradiction') { grid.set(gB); return 'solved'; }
      if (stA === 'contradiction' && stB === 'contradiction') return 'contradiction';
      let changed = false;
      if (stA === 'contradiction') {
        grid.set(gB);
        changed = true;
      } else if (stB === 'contradiction') {
        grid.set(gA);
        changed = true;
      } else {
        for (let i = 0; i < W * H; i++) {
          if (grid[i] === UNKNOWN && gA[i] !== UNKNOWN && gA[i] === gB[i]) {
            grid[i] = gA[i];
            changed = true;
          }
        }
        if (changed) {
          const st2 = propagate(grid, W, H, rowModels, colModels, rowClues, colClues);
          if (st2 === 'contradiction') return 'contradiction';
          if (st2 === 'solved') return 'solved';
        }
      }
      if (changed) moved = true;
    }
  }
  return 'stalled';
}

// Settle one search node: propagate, then probe. Returns 'solved' |
// 'stalled' | 'contradiction'.
function settle(grid, W, H, rowModels, colModels, rowClues, colClues, seed) {
  const st = propagate(grid, W, H, rowModels, colModels, rowClues, colClues, seed);
  if (st !== 'stalled') return st;
  return probe(grid, W, H, rowModels, colModels, rowClues, colClues);
}

// Depth-first search with propagation and probing at every node.
// `seed` is the row/column of the single cell set by the parent branch
// (null at root), so propagation resumes only from the lines that cell
// can affect.
function search(grid, W, H, rowModels, colModels, rowClues, colClues, depth, puzzleBudgetStart, seed) {
  if (workUsed - puzzleBudgetStart >= PER_PUZZLE_WORK_BUDGET || workUsed >= TOTAL_WORK_BUDGET) {
    workBudgetHit = true;
    return null;
  }
  const st = settle(grid, W, H, rowModels, colModels, rowClues, colClues, seed);
  if (st === 'contradiction') return null;
  if (st === 'solved') return grid;
  const cell = branchCell(grid, W, H);
  if (cell < 0) return grid;
  const py = Math.floor(cell / W);
  const px = cell % W;
  for (const value of [FILLED, EMPTY]) {
    const next = grid.slice();
    next[cell] = value;
    const solved = search(next, W, H, rowModels, colModels, rowClues, colClues, depth + 1, puzzleBudgetStart, { row: py, col: px });
    if (solved !== null) return solved;
    if (workBudgetHit) return null;
  }
  return null;
}

function solvePuzzle(puzzle) {
  const { width: W, height: H, rows, cols } = puzzle;
  const rowModels = rows.map(buildLineModel);
  const colModels = cols.map(buildLineModel);
  const grid = new Int8Array(W * H); // all UNKNOWN
  const puzzleBudgetStart = workUsed;
  const solved = search(grid, W, H, rowModels, colModels, rows, cols, 0, puzzleBudgetStart);
  if (solved !== null) return solved;
  // Budget exhausted or search failed: fall back to a format-valid grid
  // (propagated partial grid, remaining unknowns left empty). It earns 0
  // for this instance but keeps the answer well-formed.
  const fallback = new Int8Array(W * H);
  fallback.set(grid);
  propagate(fallback, W, H, rowModels, colModels, rows, cols);
  for (let i = 0; i < fallback.length; i++) if (fallback[i] === UNKNOWN) fallback[i] = EMPTY;
  return fallback;
}

function gridText(grid, W, H) {
  const lines = [];
  for (let y = 0; y < H; y++) {
    let s = '';
    for (let x = 0; x < W; x++) s += grid[y * W + x] === FILLED ? '#' : '.';
    lines.push(s);
  }
  return lines.join('\n') + '\n';
}

function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(I).sort();
  for (const id of ids) {
    const text = readFileSync(join(I, id, 'puzzle.txt'), 'utf8');
    const puzzle = parsePuzzle(text);
    const solved = solvePuzzle(puzzle);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), gridText(solved, puzzle.width, puzzle.height));
  }
}

main();

