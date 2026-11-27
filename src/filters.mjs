// Per-row filter selection. Every strategy reads allFiltered's five filterings and returns Uint8Array(height) of types.
import { deflateSync, constants } from 'node:zlib';
import { assemble } from './png.mjs';

const LOG2 = (() => {
  const t = new Float64Array(1 << 16);
  for (let i = 1; i < t.length; i++) t[i] = Math.log2(i);
  return t;
})();

/** zlib calls, the bytes they wrote and (main's whole-image trials) read: a deterministic measure of screening work. */
export const screenWork = { calls: 0, out: 0, quick: 0 };

function rowOf(all, t, y, height, stride) {
  return all.subarray((t * height + y) * stride, (t * height + y + 1) * stride);
}

function minsumCost(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function entropyCost(row, hist) {
  hist.fill(0);
  for (let i = 0; i < row.length; i++) hist[row[i]]++;
  let e = row.length * LOG2[row.length];
  for (let v = 0; v < 256; v++) if (hist[v] > 1) e -= hist[v] * LOG2[hist[v]];
  return e;
}

function pairsCost(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/** The types of a heuristic strategy: 'minsum', 'entropy', 'pairs'. Ties go to the previous row's type, then the lower. */
function heuristic(all, height, stride, kind) {
  const types = new Uint8Array(height);
  const hist = new Uint32Array(256);
  const seen = new Uint32Array(65536);
  let stamp = 0;
  let prevType = 0;
  for (let y = 0; y < height; y++) {
    let best = Infinity;
    let type = 0;
    for (let t = 0; t < 5; t++) {
      const row = rowOf(all, t, y, height, stride);
      let cost = kind === 'minsum' ? minsumCost(row) : kind === 'entropy' ? entropyCost(row, hist) : pairsCost(row, seen, ++stamp);
      if (t === prevType) cost -= 1e-6;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    types[y] = type;
    prevType = type;
  }
  return types;
}

/**
 * Brute force: each row's five filterings compressed by zlib after the `context` bytes written before it; the
 * smallest kept (ties to the previous type).
 */
export function brute(all, height, stride, { level = 4, context = 32768, strategy = constants.Z_DEFAULT_STRATEGY, zero = false } = {}) {
  const types = new Uint8Array(height);
  const row1 = stride + 1;
  const raw = new Uint8Array(height * row1);
  const trial = new Uint8Array(row1);
  let prevType = 0;
  for (let y = 0; y < height; y++) {
    const at = y * row1;
    const before = raw.subarray(Math.max(0, at - context), at);
    let best = Infinity;
    const forced = zero ? zeroRow(all, y, height, stride, prevType) : -1;
    let type = forced;
    for (let t = 0; t < 5 && forced < 0; t++) {
      trial[0] = t;
      trial.set(rowOf(all, t, y, height, stride), 1);
      const opts = { level, memLevel: 9, strategy };
      if (before.length > 0) opts.dictionary = before;
      screenWork.calls++;
      let cost = deflateSync(trial, opts).length;
      screenWork.out += cost;
      if (t === prevType) cost -= 0.5;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    if (type < 0) type = 0;
    types[y] = type;
    prevType = type;
    raw[at] = type;
    raw.set(rowOf(all, type, y, height, stride), at + 1);
  }
  return types;
}

/** A filter type turning row y into all zeros (the previous row's type first), or -1. */
function zeroRow(all, y, height, stride, prevType) {
  for (let k = 0; k < 5; k++) {
    const t = k === 0 ? prevType : k <= prevType ? k - 1 : k;
    const row = rowOf(all, t, y, height, stride);
    let zero = true;
    for (let i = 0; i < stride && zero; i++) zero = row[i] === 0;
    if (zero) return t;
  }
  return -1;
}

/** Writes rows [y0, y1) of `types` into buf from `at` (each row behind its filter byte). */
function fillRows(buf, at, all, types, y0, y1, height, stride) {
  for (let y = y0; y < y1; y++) {
    const t = types[y], o = at + (y - y0) * (stride + 1);
    buf[o] = t;
    buf.set(rowOf(all, t, y, height, stride), o + 1);
  }
}

/** zlib's bytes for raw[at, at + n) after up to `context` bytes of raw before it. */
function zlibCost(raw, at, n, level, context, buf) {
  const before = raw.subarray(Math.max(0, at - context), at);
  const opts = { level, memLevel: 9 };
  if (before.length > 0) opts.dictionary = before;
  screenWork.calls++;
  const z = deflateSync(buf.subarray(0, n), opts).length;
  screenWork.out += z;
  return z;
}

function sameTypes(x, y, y0, y1) {
  for (let i = y0; i < y1; i++) if (x[i] !== y[i]) return false;
  return true;
}

/**
 * Strips: rows taken `rows` at a time, every row of a strip one filter, the five compressed by zlib at `level` after
 * the `context` bytes written before the strip; the smallest kept (ties to the previous strip's type).
 */
function strips(all, height, stride, { rows = 16, level = 6, context = 32768, ahead = 0, extra = [], fixed = [0, 1, 2, 3, 4] } = {}) {
  const row1 = stride + 1, types = new Uint8Array(height), raw = new Uint8Array(height * row1), buf = new Uint8Array((rows + ahead) * row1);
  const candidates = fixed.map((t) => new Uint8Array(height).fill(t));
  for (const strategy of extra) candidates.push(chooseFilters(all, height, stride, strategy));
  let prev = 0;
  for (let y0 = 0; y0 < height; y0 += rows) {
    const y1 = Math.min(height, y0 + rows), ye = Math.min(height, y1 + ahead), at = y0 * row1;
    let best = Infinity, pick = 0;
    const sizes = [];
    for (let c = 0; c < candidates.length; c++) {
      let same = -1;
      for (let d = 0; d < c && same < 0; d++) if (sameTypes(candidates[c], candidates[d], y0, ye)) same = d;
      if (same >= 0) sizes.push(sizes[same]);
      else {
        types.set(candidates[c].subarray(y0, ye), y0);
        fillRows(buf, 0, all, types, y0, ye, height, stride);
        sizes.push(zlibCost(raw, at, (ye - y0) * row1, level, context, buf));
      }
      const cost = sizes[c] - (c === prev ? 0.5 : 0);
      if (cost < best) { best = cost; pick = c; }
    }
    types.set(candidates[pick].subarray(y0, y1), y0);
    fillRows(raw, at, all, types, y0, y1, height, stride);
    prev = pick;
  }
  return types;
}

/**
 * Refines `types` in place: each block of `rows` rows tries the five filters, weighed by zlib on the block and the
 * `ahead` rows after it (the current types there) after the bytes before it; `passes` sweeps top to bottom.
 */
export function refineFilters(all, height, stride, types, { rows = 4, ahead = 16, level = 6, context = 32768, passes = 2, near = Infinity } = {}) {
  const row1 = stride + 1, buf = new Uint8Array((rows + ahead) * row1);
  const edge = new Int32Array(height + 1).fill(height * 2);
  for (let y = 1; y < height; y++) if (types[y] !== types[y - 1]) edge[y] = 0;
  for (let y = 1; y <= height; y++) edge[y] = Math.min(edge[y], edge[y - 1] + 1);
  for (let y = height - 1; y >= 0; y--) edge[y] = Math.min(edge[y], edge[y + 1] + 1);
  const raw = assemble(all, types, height, stride);
  for (let pass = 0; pass < passes; pass++) {
    let changed = 0;
    for (let y0 = 0; y0 < height; y0 += rows) {
      const y1 = Math.min(height, y0 + rows), ye = Math.min(height, y1 + ahead), at = y0 * row1;
      let close = false;
      for (let y = y0; y < y1 && !close; y++) close = edge[y] <= near;
      if (!close) continue;
      const save = types.slice(y0, y1);
      fillRows(buf, 0, all, types, y1, ye, height, stride);
      buf.copyWithin((y1 - y0) * row1, 0, (ye - y1) * row1);
      let best = Infinity, type = -1;
      for (let t = 0; t < 5; t++) {
        types.fill(t, y0, y1);
        fillRows(buf, 0, all, types, y0, y1, height, stride);
        const uniform = save.every((v) => v === t);
        const cost = zlibCost(raw, at, (ye - y0) * row1, level, context, buf) - (uniform ? 0.5 : 0);
        if (cost < best) { best = cost; type = t; }
      }
      types.set(save, y0);
      if (!save.every((v) => v === type)) {
        types.fill(type, y0, y1);
        fillRows(raw, at, all, types, y0, y1, height, stride);
        changed++;
      }
    }
    if (changed === 0) break;
  }
  return types;
}

/** Unfiltered rows, but Up (all zeros) for each row equal to the one above it. */
function dupUp(all, height, stride) {
  const types = new Uint8Array(height);
  for (let y = 1; y < height; y++) {
    const row = rowOf(all, 2, y, height, stride);
    let zero = true;
    for (let i = 0; i < stride && zero; i++) zero = row[i] === 0;
    if (zero) types[y] = 2;
  }
  return types;
}

const EDGE = { refine: { rows: 24, level: 9, extra: ['pairs'] }, rows: 4, ahead: 8, level: 6, passes: 1, near: 8 };

/**
 * Filter types for `strategy`: 0..4 (fixed), 'minsum', 'entropy', 'pairs', 'brute', 'brute9', 'dupup', 'edge' (pairs-aware
 * strips refined near filter changes), or an object: {rows, level, context, ahead, extra} strips or
 * {refine, rows, ahead, level, passes, near}.
 */
export function chooseFilters(all, height, stride, strategy) {
  if (strategy === 'edge') return chooseFilters(all, height, stride, EDGE);
  if (typeof strategy === 'number') return new Uint8Array(height).fill(strategy);
  if (strategy === 'dupup') return dupUp(all, height, stride);
  if (typeof strategy === 'object' && strategy.refine !== undefined) return refineFilters(all, height, stride, chooseFilters(all, height, stride, strategy.refine), strategy);
  if (typeof strategy === 'object') return strips(all, height, stride, strategy);
  if (strategy === 'brute') return brute(all, height, stride);
  if (strategy === 'brute9') return brute(all, height, stride, { level: 9 });
  return heuristic(all, height, stride, strategy);
}
