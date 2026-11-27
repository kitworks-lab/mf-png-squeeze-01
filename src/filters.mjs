// Per-row filter selection. Every strategy reads allFiltered's five filterings and returns Uint8Array(height) of types.
import { deflateSync, constants } from 'node:zlib';

const LOG2 = (() => {
  const t = new Float64Array(1 << 16);
  for (let i = 1; i < t.length; i++) t[i] = Math.log2(i);
  return t;
})();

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
function brute(all, height, stride, { level = 4, context = 32768, strategy = constants.Z_DEFAULT_STRATEGY } = {}) {
  const types = new Uint8Array(height);
  const row1 = stride + 1;
  const raw = new Uint8Array(height * row1);
  const trial = new Uint8Array(row1);
  let prevType = 0;
  for (let y = 0; y < height; y++) {
    const at = y * row1;
    const before = raw.subarray(Math.max(0, at - context), at);
    let best = Infinity;
    let type = 0;
    for (let t = 0; t < 5; t++) {
      trial[0] = t;
      trial.set(rowOf(all, t, y, height, stride), 1);
      const opts = { level, memLevel: 9, strategy };
      if (before.length > 0) opts.dictionary = before;
      let cost = deflateSync(trial, opts).length;
      if (t === prevType) cost -= 0.5;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    types[y] = type;
    prevType = type;
    raw[at] = type;
    raw.set(rowOf(all, type, y, height, stride), at + 1);
  }
  return types;
}

/** Filter types for `strategy`: 0..4 (fixed), 'minsum', 'entropy', 'pairs', 'brute', 'brute9'. */
export function chooseFilters(all, height, stride, strategy) {
  if (typeof strategy === 'number') return new Uint8Array(height).fill(strategy);
  if (strategy === 'brute') return brute(all, height, stride);
  if (strategy === 'brute9') return brute(all, height, stride, { level: 9 });
  return heuristic(all, height, stride, strategy);
}
