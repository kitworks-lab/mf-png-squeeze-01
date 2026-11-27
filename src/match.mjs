// Match graph: every position's Pareto-optimal (length, smallest distance) LZ77 edges, packed in flat pools.
export const WSIZE = 32768;
const WMASK = WSIZE - 1, MAXM = 258;
const hash3 = (raw, i) => Math.imul((raw[i] << 16) | (raw[i + 1] << 8) | raw[i + 2], 0x9e3779b1) >>> 17;
const hash4 = (raw, i) => Math.imul((raw[i] << 24) | (raw[i + 1] << 16) | (raw[i + 2] << 8) | raw[i + 3], 0x9e3779b1) >>> 16;

/** rle[i - lo] = run of bytes equal to raw[i] starting at i (capped at 258), for i in [lo, hi). */
export function runLengths(raw, lo, hi) {
  const rle = new Uint16Array(hi - lo);
  for (let i = hi - 1; i >= lo; i--) rle[i - lo] = i + 1 < hi && raw[i + 1] === raw[i] ? Math.min(MAXM, rle[i + 1 - lo] + 1) : 1;
  return rle;
}

/** Length of the match of raw[pos..] against raw[p..], at most maxLen, skipping whole runs at once. */
export function matchLen(raw, rle, lo, p, pos, maxLen) {
  let len = 0;
  while (len < maxLen) {
    const a = p + len, b = pos + len;
    if (raw[a] !== raw[b]) break;
    const ra = rle[a - lo], rb = rle[b - lo];
    if (ra !== rb) { len += ra < rb ? ra : rb; break; }
    len += ra;
  }
  return len < maxLen ? len : maxLen;
}

/** PNG-shaped distances worth probing directly: pixel left, row up, two rows up, eight rows up. */
export function strideProbes(stride, bpp) {
  const out = [];
  if (bpp > 0) out.push(bpp);
  if (stride > 0) for (const m of [1, 2, 8]) out.push(m * (stride + 1));
  return Int32Array.from(new Set(out.filter((d) => d >= 1 && d <= WSIZE)).values()).sort();
}

/** A finder over raw with lookback from `lo` and run lengths valid up to `hi`. */
export function createFinder(raw, lo, hi, opts = {}) {
  return {
    raw, lo, rle: runLengths(raw, lo, hi),
    chain3: opts.chain3 ?? 128, chain4: opts.chain4 ?? 64,
    probes: strideProbes(opts.stride ?? 0, opts.bpp ?? 0),
    head3: new Int32Array(1 << 15).fill(-1), prev3: new Int32Array(WSIZE).fill(-1),
    head4: new Int32Array(1 << 16).fill(-1), prev4: new Int32Array(WSIZE).fill(-1),
    cd: new Int32Array(512), cl: new Int32Array(512),
  };
}

/** Adds position i to the hash chains (long-run interiors are skipped: only a run's last full-length start matters). */
export function insertAt(f, i) {
  const { raw, rle, lo } = f;
  if (i + 3 > raw.length) return;
  if (rle[i - lo] >= MAXM && i + 1 - lo < rle.length && rle[i + 1 - lo] >= MAXM) return;
  const h = hash3(raw, i);
  f.prev3[i & WMASK] = f.head3[h]; f.head3[h] = i;
  if (i + 4 > raw.length) return;
  const g = hash4(raw, i);
  f.prev4[i & WMASK] = f.head4[g]; f.head4[g] = i;
}

/** Fills outLen/outDist from `at` with the Pareto pairs at pos (lengths and distances strictly increasing); returns count. */
export function findMatchesAt(f, pos, end, outLen, outDist, at = 0) {
  const { raw, rle, lo, cd, cl } = f;
  const maxLen = Math.min(MAXM, end - pos);
  if (maxLen < 3) return 0;
  if (pos > 0 && raw[pos - 1] === raw[pos] && rle[pos - lo] >= maxLen) { outLen[at] = maxLen; outDist[at] = 1; return 1; }
  let k = 0;
  for (let j = 0; j < f.probes.length; j++) {
    const d = f.probes[j];
    if (pos - d < 0) break;
    const len = matchLen(raw, rle, lo, pos - d, pos, maxLen);
    if (len >= 3) { cd[k] = d; cl[k++] = len; }
  }
  if (pos + 4 <= raw.length) {
    let best = 2, p = f.head4[hash4(raw, pos)];
    for (let depth = f.chain4; p >= 0 && pos - p <= WSIZE && depth-- > 0; ) {
      if (raw[p + best] === raw[pos + best]) {
        const len = matchLen(raw, rle, lo, p, pos, maxLen);
        if (len > best) { cd[k] = pos - p; cl[k++] = best = len; if (len >= maxLen) break; }
      }
      const next = f.prev4[p & WMASK];
      if (next >= p) break;
      p = next;
    }
  }
  {
    const b0 = raw[pos], b1 = raw[pos + 1], b2 = raw[pos + 2];
    let p = f.head3[hash3(raw, pos)];
    for (let depth = f.chain3; p >= 0 && pos - p <= WSIZE && depth-- > 0; ) {
      if (raw[p] === b0 && raw[p + 1] === b1 && raw[p + 2] === b2) { cd[k] = pos - p; cl[k++] = matchLen(raw, rle, lo, p, pos, maxLen); break; }
      const next = f.prev3[p & WMASK];
      if (next >= p) break;
      p = next;
    }
  }
  for (let i = 1; i < k; i++) {
    const d = cd[i], l = cl[i];
    let j = i - 1;
    while (j >= 0 && (cd[j] > d || (cd[j] === d && cl[j] < l))) { cd[j + 1] = cd[j]; cl[j + 1] = cl[j]; j--; }
    cd[j + 1] = d; cl[j + 1] = l;
  }
  let n = 0;
  for (let i = 0, best = 2; i < k; i++) if (cl[i] > best) { best = cl[i]; outLen[at + n] = best; outDist[at + n++] = cd[i]; }
  return n;
}

/**
 * Scans [start, end) once (lookback window from start - 32768) and returns
 * {start, end, offset: Uint32Array(n + 1), len: Uint16Array, dist: Uint16Array, count}: edges of position start + i
 * are at [offset[i], offset[i + 1]), lengths never past `end`.
 */
export function extractMatchGraph(raw, start = 0, end = raw.length, opts = {}) {
  const lo = Math.max(0, start - WSIZE), hi = Math.min(raw.length, end + MAXM), n = end - start;
  const f = createFinder(raw, lo, hi, opts);
  const offset = new Uint32Array(n + 1);
  let cap = Math.max(4096, n * 2), len = new Uint16Array(cap), dist = new Uint16Array(cap), ne = 0;
  for (let i = lo; i < end; i++) {
    if (i >= start) {
      offset[i - start] = ne;
      if (ne + 512 > cap) {
        cap = Math.ceil(cap * 1.5) + 512;
        const nl = new Uint16Array(cap), nd = new Uint16Array(cap);
        nl.set(len.subarray(0, ne)); nd.set(dist.subarray(0, ne));
        len = nl; dist = nd;
      }
      ne += findMatchesAt(f, i, end, len, dist, ne);
    }
    insertAt(f, i);
  }
  offset[n] = ne;
  return { start, end, offset, len: len.slice(0, ne), dist: dist.slice(0, ne), count: ne };
}