import { DIST_SYM } from './huffman.mjs';
// Match graph: every position's Pareto-optimal (length, smallest distance) LZ77 edges, packed in flat pools.
// Matches come from a binary-tree match finder (LZMA's bt) and PNG-shaped probes: for each length, the closest position.
export const WSIZE = 32768;
const WMASK = WSIZE - 1, MAXM = 258, HBITS = 16;
const hash3 = (raw, i) => Math.imul((raw[i] << 16) | (raw[i + 1] << 8) | raw[i + 2], 0x9e3779b1) >>> (32 - HBITS);

/** rle[i - lo] = run of bytes equal to raw[i] starting at i (capped at 258), for i in [lo, hi). */
export function runLengths(raw, lo, hi) {
  const rle = new Uint16Array(hi - lo);
  for (let i = hi - 1; i >= lo; i--) rle[i - lo] = i + 1 < hi && raw[i + 1] === raw[i] ? Math.min(MAXM, rle[i + 1 - lo] + 1) : 1;
  return rle;
}

/** per[i - lo] = how many bytes from i on repeat the byte p before them (raw[k] === raw[k - p]), capped at 258. */
export function periodicRuns(raw, lo, hi, p) {
  const per = new Uint16Array(hi - lo);
  for (let i = hi - 1; i >= lo; i--) {
    if (i - p < 0 || raw[i] !== raw[i - p]) continue;
    const next = i + 1 < hi ? per[i + 1 - lo] : 0;
    per[i - lo] = next < MAXM ? next + 1 : MAXM;
  }
  return per;
}

/** Length of the match of raw[pos..] against raw[p..] from `len` on, at most maxLen, skipping whole runs at once. */
export function matchLen(raw, rle, lo, p, pos, maxLen, len = 0) {
  while (len < maxLen) {
    const a = p + len, b = pos + len;
    if (raw[a] !== raw[b]) break;
    const ra = rle[a - lo], rb = rle[b - lo];
    if (ra !== rb) { len += ra < rb ? ra : rb; break; }
    len += ra;
  }
  return len < maxLen ? len : maxLen;
}

/** w[i - lo]: raw[i..i + 3] little-endian (zero past the end), for i in [lo, hi). */
function words(raw, lo, hi) {
  const w = new Int32Array(hi - lo), n = raw.length;
  for (let i = lo; i < hi; i++) w[i - lo] = raw[i] | (i + 1 < n ? raw[i + 1] << 8 : 0) | (i + 2 < n ? raw[i + 2] << 16 : 0) | (i + 3 < n ? raw[i + 3] << 24 : 0);
  return w;
}

/** matchLen by four bytes at a time (whole equal runs at once); equal results. */
function matchLenW(w, rle, lo, p, pos, maxLen, len) {
  while (len < maxLen) {
    const a = p + len - lo, b = pos + len - lo, x = w[a] ^ w[b];
    if (x !== 0) { len += (31 - Math.clz32(x & -x)) >> 3; break; }
    const ra = rle[a], rb = rle[b];
    if (ra !== rb) { len += ra < rb ? ra : rb; break; }
    len += ra > 4 ? ra : 4;
  }
  return len < maxLen ? len : maxLen;
}

/** PNG-shaped distances worth probing directly: pixel left, two pixels left, one, two, four and eight rows up. */
export function strideProbes(stride, bpp) {
  const out = [];
  if (bpp > 0) out.push(bpp, 2 * bpp);
  if (stride > 0) for (const m of [1, 2, 4, 8]) out.push(m * (stride + 1));
  return Int32Array.from(new Set(out.filter((d) => d >= 1 && d < WSIZE)).values()).sort();
}

/** A finder over raw with lookback from `lo` and run lengths valid up to `hi`. */
export function createFinder(raw, lo, hi, opts = {}) {
  const bpp = opts.bpp ?? 0;
  return {
    raw, lo, hi, rle: runLengths(raw, lo, hi), w: words(raw, lo, hi),
    period: bpp > 1 ? bpp : 0, per: bpp > 1 ? periodicRuns(raw, lo, hi, bpp) : null,
    depth: opts.depth ?? 96,
    probes: strideProbes(opts.stride ?? 0, bpp),
    head: new Int32Array(1 << HBITS).fill(-1), son: new Int32Array(2 * WSIZE).fill(-1),
    cd: new Int32Array(512), cl: new Int32Array(512), runs: null, runPos: -2,
  };
}

/** True when position i is inside a long run (of period 1 or bpp) whose matches are known without a search. */
function interior(f, i) {
  const k = i - f.lo;
  if (k + 1 >= f.rle.length) return false;
  if (f.rle[k] >= MAXM && f.rle[k + 1] >= MAXM) return true;
  return f.per !== null && f.per[k] >= MAXM && f.per[k + 1] >= MAXM;
}

/**
 * Inserts position pos into the binary tree, recording into cd/cl from k on each strictly longer match met on the way
 * (when `record`); returns the new count.
 */
function treeInsert(f, pos, record, k) {
  const raw = f.raw, rle = f.rle, lo = f.lo, son = f.son, cd = f.cd, cl = f.cl, w = f.w;
  const limit = Math.min(MAXM, f.hi - pos);
  if (limit < 3) return k;
  const h = hash3(raw, pos);
  let cur = f.head[h];
  f.head[h] = pos;
  let ptr1 = (pos & WMASK) << 1, ptr0 = ptr1 + 1, len0 = 0, len1 = 0, best = 2;
  const pl = pos - lo;
  for (let depth = f.depth; ; ) {
    if (cur < 0 || pos - cur >= WSIZE || depth-- === 0) { son[ptr0] = -1; son[ptr1] = -1; return k; }
    const pair = (cur & WMASK) << 1, cl0 = cur - lo;
    let len = len0 < len1 ? len0 : len1;
    let x = w[cl0 + len] ^ w[pl + len];
    if ((x & 255) === 0) {
      for (;;) {
        if (x !== 0) { len += (31 - Math.clz32(x & -x)) >> 3; break; }
        const ra = rle[cl0 + len], rb = rle[pl + len];
        if (ra !== rb) { len += ra < rb ? ra : rb; break; }
        len += ra > 4 ? ra : 4;
        if (len >= limit) break;
        x = w[cl0 + len] ^ w[pl + len];
      }
      if (len > limit) len = limit;
      if (len > best) {
        best = len;
        if (record) { cd[k] = pos - cur; cl[k++] = len; }
      }
      if (len >= limit) { son[ptr1] = son[pair]; son[ptr0] = son[pair + 1]; return k; }
    }
    if (raw[cur + len] < raw[pos + len]) { son[ptr1] = cur; ptr1 = pair + 1; cur = son[ptr1]; len1 = len; }
    else { son[ptr0] = cur; ptr0 = pair; cur = son[ptr0]; len0 = len; }
  }
}

/** Adds position i to the tree without recording matches (long-run interiors are skipped). */
export function insertAt(f, i) {
  if (!interior(f, i)) treeInsert(f, i, false, 0);
}

/** Fills outLen/outDist from `at` with the Pareto pairs at pos (lengths and distances strictly increasing) and inserts pos; returns count. */
export function findMatchesAt(f, pos, end, outLen, outDist, at = 0) {
  const { raw, rle, lo, cd, cl, per, period, w } = f;
  const maxLen = Math.min(MAXM, end - pos);
  const inside = interior(f, pos);
  if (maxLen < 3) { if (!inside) treeInsert(f, pos, false, 0); return 0; }
  let k = 0;
  if (pos > 0 && raw[pos - 1] === raw[pos] && rle[pos - lo] >= maxLen) {
    if (!inside) treeInsert(f, pos, false, 0);
    outLen[at] = maxLen; outDist[at] = 1; return 1;
  }
  if (per !== null && pos >= period && per[pos - lo] >= maxLen) {
    for (let d = 1; d < period; d++) {
      const len = matchLenW(w, rle, lo, pos - d, pos, maxLen, 0);
      if (len >= 3) { cd[k] = d; cl[k++] = len; }
    }
    cd[k] = period; cl[k++] = maxLen;
    if (!inside) treeInsert(f, pos, false, 0);
  } else {
    const probes = f.probes, runs = f.runs ?? (f.runs = new Int32Array(probes.length)), fresh = f.runPos !== pos - 1;
    f.runPos = pos;
    for (let j = 0; j < probes.length; j++) {
      const d = probes[j];
      if (pos - d < 0) { for (let r = j; r < probes.length; r++) runs[r] = 0; break; }
      let len;
      if (per !== null && d === period) len = Math.min(per[pos - lo], maxLen);
      else {
        const r = fresh ? 0 : runs[j] - 1;
        len = r >= MAXM - 1 || r >= maxLen ? matchLenW(w, rle, lo, pos - d, pos, maxLen, Math.min(r, maxLen)) : r > 0 ? r : matchLenW(w, rle, lo, pos - d, pos, maxLen, 0);
        runs[j] = len;
      }
      if (len >= 3) { cd[k] = d; cl[k++] = len; }
    }
    k = inside ? k : treeInsert(f, pos, true, k);
  }
  for (let i = 0; i < k; i++) if (cl[i] > maxLen) cl[i] = maxLen;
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
    if (i < start) { insertAt(f, i); continue; }
    offset[i - start] = ne;
    if (ne + 512 > cap) {
      cap = Math.ceil(cap * 1.5) + 512;
      const nl = new Uint16Array(cap), nd = new Uint16Array(cap);
      nl.set(len.subarray(0, ne)); nd.set(dist.subarray(0, ne));
      len = nl; dist = nd;
    }
    ne += findMatchesAt(f, i, end, len, dist, ne);
  }
  offset[n] = ne;
  const dsym = new Uint8Array(ne);
  for (let i = 0; i < ne; i++) dsym[i] = DIST_SYM[dist[i]];
  return { start, end, offset, len: len.slice(0, ne), dist: dist.slice(0, ne), dsym, count: ne };
}