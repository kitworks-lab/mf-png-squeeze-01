// Zopfli-class zlib encoder: iterated shortest-path LZ77 over a cached match graph, block splitting, exact block choice.
import { deflateSync, constants } from 'node:zlib';
import { LEN_SYM, LEN_EXTRA, DIST_SYM, DIST_EXTRA, BitWriter, countFreqs, calcBlockBits, buildCodeLengths, writeBlock } from './huffman.mjs';
import { extractMatchGraph } from './match.mjs';
import { adler32 } from './png.mjs';

function modelOf(llBits, dBits) {
  const m = { lit: new Float64Array(256), len: new Float64Array(259), dist: new Float64Array(30) };
  for (let s = 0; s < 256; s++) m.lit[s] = llBits[s];
  for (let l = 3; l <= 258; l++) m.len[l] = llBits[257 + LEN_SYM[l]] + LEN_EXTRA[LEN_SYM[l]];
  for (let d = 0; d < 30; d++) m.dist[d] = dBits[d] + DIST_EXTRA[d];
  m.nb = new Uint16Array(260).fill(999);
  for (let l = 258, b = 258; l >= 3; l--) { if (l < 258 && m.len[l] < m.len[l + 1]) b = l; m.nb[l] = b; }
  return m;
}

function entropyBits(freq) {
  const out = new Float64Array(freq.length);
  let total = 0;
  for (let i = 0; i < freq.length; i++) total += freq[i];
  if (total <= 0) return out.fill(freq.length === 30 ? 5 : 8);
  const lt = Math.log2(total);
  for (let i = 0; i < freq.length; i++) out[i] = freq[i] > 0 ? lt - Math.log2(freq[i]) : lt + 1;
  return out;
}

function huffBits(freq) {
  const lens = buildCodeLengths(freq, 15), out = new Float64Array(freq.length);
  for (let i = 0; i < freq.length; i++) out[i] = lens[i] || 15;
  return out;
}

const SEG = [new Int32Array(260), new Float64Array(260), new Int32Array(260), new Float64Array(260)], mB = new Float64Array(512), mD = new Uint16Array(512);

/**
 * Shortest path over raw[ps, pe) under model m; returns tokens {len, dist} (dist 0: literal byte len). Inside a run of
 * maximal matches (258 bytes here and at the position before) a position relaxes its literal and each edge at its full
 * length only, so every alignment through the run stays reachable at a few steps a byte. A length l costing no less than
 * l + 1 (m.nb skips them) is skipped where the previous position offered l + 1 from a base no higher: it cannot improve.
 */
function parse(g, raw, ps, pe, m, ws) {
  const n = pe - ps, gs = g.start, off = g.offset, el = g.len, ed = g.dist, es = g.dsym;
  ws.meter.work += n + off[pe - gs] - off[ps - gs];
  const { cost, bt } = ws, lit = m.lit, lenC = m.len, distC = m.dist, NB = m.nb;
  cost.fill(Infinity, 0, n + 1);
  cost[0] = 0;
  let [pHi, pB, nHi, nB] = SEG, pn = 0;
  for (let i = ps, prevMax = 0; i < pe; i++) {
    const k = i - ps, c = cost[k], lim = pe - i;
    const t = c + lit[raw[i]];
    if (t < cost[k + 1]) { cost[k + 1] = t; bt[k + 1] = 1; }
    const e0 = off[i - gs], e1 = off[i - gs + 1];
    if (prevMax === 258 && e1 > e0 && el[e1 - 1] === 258 && lim >= 258) {
      for (let e = e0; e < e1; e++) {
        const L = el[e], D = ed[e], v = c + distC[es[e]] + lenC[L];
        if (v < cost[k + L]) { cost[k + L] = v; bt[k + L] = L | D << 9; }
      }
      pn = 0;
      continue;
    }
    let prev = 2, cn = 0, q = 0;
    for (let e = e1 - 1, mc = Infinity, mdd = 0; e >= e0; e--) {
      const dv = distC[es[e]];
      if (dv < mc) { mc = dv; mdd = ed[e]; }
      mB[e - e0] = mc; mD[e - e0] = mdd;
    }
    for (let e = e0; e < e1; e++) {
      let L = el[e];
      if (L > lim) L = lim;
      if (L <= prev) continue;
      const D = mD[e - e0], D9 = D << 9, dc = c + mB[e - e0];
      nHi[cn] = L; nB[cn++] = dc;
      for (let l = prev + 1; l <= L; ) {
        while (q < pn && pHi[q] <= l) q++;
        const hi = q < pn && pHi[q] <= L ? pHi[q] - 1 : L;
        if (q < pn && dc >= pB[q]) {
          for (let x = NB[l]; x <= hi; x = NB[x + 1]) {
            const v = dc + lenC[x];
            if (v < cost[k + x]) { cost[k + x] = v; bt[k + x] = x | D9; }
          }
        } else {
          for (let x = l; x <= hi; x++) {
            const v = dc + lenC[x];
            if (v < cost[k + x]) { cost[k + x] = v; bt[k + x] = x | D9; }
          }
        }
        l = hi + 1;
      }
      prev = L;
      if (prev >= lim) break;
    }
    prevMax = prev;
    const tH = pHi, tB = pB; pHi = nHi; pB = nB; nHi = tH; nB = tB; pn = cn;
  }
  let cnt = 0;
  for (let j = n; j > 0; j -= bt[j] & 511) cnt++;
  ws.meter.work += 9 * cnt;
  const tl = new Uint16Array(cnt), td = new Uint16Array(cnt);
  for (let j = n, t = cnt; j > 0; ) {
    const b = bt[j], l = b & 511;
    t--;
    if (b > 511) { tl[t] = l; td[t] = b >>> 9; } else tl[t] = raw[ps + j - 1];
    j -= l;
  }
  return { len: tl, dist: td };
}
/** Lazy greedy tokens over the graph (the longest edge unless the next position's is longer): the iterations' start. */
function lazyParse(g, raw, ps, pe, ws) {
  const gs = g.start, off = g.offset, el = g.len, ed = g.dist, tl = new Uint16Array(pe - ps), td = new Uint16Array(pe - ps);
  const longest = (i) => {
    const e1 = off[i - gs + 1];
    if (e1 === off[i - gs]) return 0;
    const L = Math.min(el[e1 - 1], pe - i);
    return L >= 3 ? L : 0;
  };
  ws.meter.work += (pe - ps) >> 2;
  let cnt = 0;
  for (let i = ps; i < pe; ) {
    const L = longest(i);
    if (L > 0 && !(i + 1 < pe && longest(i + 1) > L)) { tl[cnt] = L; td[cnt++] = ed[off[i - gs + 1] - 1]; i += L; }
    else { tl[cnt++] = raw[i]; i++; }
  }
  return { len: tl.slice(0, cnt), dist: td.slice(0, cnt) };
}

/** Bits a symbol under model costs extrapolated a step along their last change (momentum), never below half a bit. */
function extrapolate(cur, prev) {
  if (prev === null) return cur;
  const out = new Float64Array(cur.length);
  for (let i = 0; i < cur.length; i++) out[i] = Math.max(0.5, cur[i] + MOMENTUM * (cur[i] - prev[i]));
  return out;
}
const MOMENTUM = 0.5;

function randomize(freq, rng) {
  for (let i = 0; i < freq.length; i++) {
    rng.s = (Math.imul(rng.s, 1103515245) + 12345) >>> 0;
    if (((rng.s >>> 8) % 3) === 0) { rng.s = (Math.imul(rng.s, 1103515245) + 12345) >>> 0; freq[i] = freq[(rng.s >>> 8) % freq.length]; }
  }
}

/**
 * Iterated cost-model refinement on raw[ps, pe): the tokens with the smallest exact single-block size. Without `init`
 * the start is the lazy parse and a parse seeded by the bytes' own entropy (matches priced from the lazy parse plus
 * SEED_PENALTY bits); with `init` (a block's tokens) a last pass prices by exact Huffman lengths. Iterations stop once
 * ws.meter.work (positions, edges and 9 a token parsed) reaches `limit`.
 */
const SEED_PENALTY = 4;
function optimizeRange(g, raw, ps, pe, iterations, init, ws, seed = 1, patience = Infinity, minGain = 0, limit = Infinity) {
  let best = null;
  const consider = (tokens) => {
    const f = countFreqs(tokens), bits = calcBlockBits(f.lit, f.dist, pe - ps, 0);
    if (!best || bits < best.bits) best = { tokens, bits, lit: f.lit, dist: f.dist };
    return { f, bits };
  };
  let f;
  if (init !== null) ({ f } = consider(init));
  else {
    const lazy = consider(lazyParse(g, raw, ps, pe, ws)).f, hist = new Float64Array(286);
    for (let i = ps; i < pe; i++) hist[raw[i]]++;
    const lit = entropyBits(hist), lb = entropyBits(Float64Array.from(lazy.lit)), pen = SEED_PENALTY;
    for (let s = 257; s < 286; s++) lit[s] = lb[s] + pen;
    lit[256] = 15;
    ({ f } = consider(parse(g, raw, ps, pe, modelOf(lit, entropyBits(Float64Array.from(lazy.dist))), ws)));
  }
  let sl = Float64Array.from(f.lit), sd = Float64Array.from(f.dist), last = -1, w = 0;
  const rng = { s: seed };
  let pl = null, pd = null;
  for (let it = 0, stale = 0; it < iterations && stale < patience && ws.meter.work < limit; it++) {
    const before = best.bits;
    const bl = entropyBits(sl), bd = entropyBits(sd);
    const r = consider(parse(g, raw, ps, pe, modelOf(extrapolate(bl, pl), extrapolate(bd, pd)), ws));
    pl = bl; pd = bd;
    if (it > 3 && r.bits === last) {
      sl = Float64Array.from(best.lit); sd = Float64Array.from(best.dist);
      randomize(sl, rng); randomize(sd, rng); w = 0.5;
      sl[256] = 1;
      pl = null; pd = null;
    } else {
      for (let i = 0; i < 286; i++) sl[i] = r.f.lit[i] + w * sl[i];
      for (let i = 0; i < 30; i++) sd[i] = r.f.dist[i] + w * sd[i];
    }
    last = r.bits;
    stale = best.bits < before - before * minGain ? 0 : stale + 1;
  }
  if (init !== null) consider(parse(g, raw, ps, pe, modelOf(huffBits(best.lit), huffBits(best.dist)), ws));
  return best;
}
function addRange(tokens, a, b, lit, dist) {
  const tl = tokens.len, td = tokens.dist;
  for (let i = a; i < b; i++) {
    const d = td[i];
    if (d === 0) lit[tl[i]]++;
    else { lit[257 + LEN_SYM[tl[i]]]++; dist[DIST_SYM[d]]++; }
  }
}

function rangeBits(tokens, pos, a, b) {
  const lit = new Uint32Array(286), dist = new Uint32Array(30);
  addRange(tokens, a, b, lit, dist);
  lit[256] = 1;
  return calcBlockBits(lit, dist, pos[b] - pos[a], 1);
}

/**
 * Bits of [a, x) and [x, b) as two blocks, for each of the ascending points xs: one pass over the tokens, the right
 * block's counts the whole's less the left's.
 */
function splitCosts(tokens, pos, a, b, whole, xs, out) {
  const lit = new Uint32Array(286), dist = new Uint32Array(30), rl = new Uint32Array(286), rd = new Uint32Array(30);
  for (let j = 0, at = a; j < xs.length; j++) {
    addRange(tokens, at, xs[j], lit, dist);
    at = xs[j];
    for (let i = 0; i < 286; i++) rl[i] = whole.lit[i] - lit[i];
    for (let i = 0; i < 30; i++) rd[i] = whole.dist[i] - dist[i];
    lit[256] = 1; rl[256] = 1;
    out[j] = calcBlockBits(lit, dist, pos[xs[j]] - pos[a], 0) + calcBlockBits(rl, rd, pos[b] - pos[xs[j]], 0);
    lit[256] = 0;
  }
}

/** The split point of [a, b) (a + 1 <= x < b) found by a narrowing search (nine probes a step), and its bits. */
function findSplit(tokens, pos, a, b) {
  const whole = { lit: new Uint32Array(286), dist: new Uint32Array(30) };
  addRange(tokens, a, b, whole.lit, whole.dist);
  let start = a + 1, end = b, at = start, lastBest = Infinity;
  const p = new Int32Array(9), vp = new Float64Array(9);
  while (end - start > 9) {
    for (let i = 0; i < 9; i++) p[i] = start + (i + 1) * Math.floor((end - start) / 10);
    splitCosts(tokens, pos, a, b, whole, p, vp);
    let bi = 0;
    for (let i = 1; i < 9; i++) if (vp[i] < vp[bi]) bi = i;
    if (vp[bi] > lastBest) break;
    start = bi === 0 ? start : p[bi - 1];
    end = bi === 8 ? end : p[bi + 1];
    at = p[bi]; lastBest = vp[bi];
  }
  if (end - start <= 9) {
    const xs = new Int32Array(end - start), vs = new Float64Array(end - start);
    for (let i = 0; i < xs.length; i++) xs[i] = start + i;
    splitCosts(tokens, pos, a, b, whole, xs, vs);
    for (let i = 0; i < xs.length; i++) if (vs[i] < lastBest) { lastBest = vs[i]; at = xs[i]; }
  }
  return [at, lastBest];
}
/** Token indices splitting `tokens` into at most maxBlocks blocks, each split strictly saving bits. */
function splitPoints(tokens, pos, maxBlocks) {
  const T = tokens.len.length, splits = [], done = new Set();
  let a = 0, b = T;
  while (splits.length + 1 < maxBlocks) {
    if (b - a < 10) done.add(a);
    else {
      const [m, v] = findSplit(tokens, pos, a, b);
      if (m <= a || m >= b || v >= rangeBits(tokens, pos, a, b) - SPLIT_MIN) done.add(a);
      else { splits.push(m); splits.sort((x, y) => x - y); }
    }
    let bestSize = -1;
    for (let i = 0; i <= splits.length; i++) {
      const s = i === 0 ? 0 : splits[i - 1], e = i === splits.length ? T : splits[i];
      if (!done.has(s) && pos[e] - pos[s] > bestSize) { bestSize = pos[e] - pos[s]; a = s; b = e; }
    }
    if (bestSize < 0) break;
  }
  return splits;
}

// Graph building charged to the meter in parse units: per position, per tree step and per edge kept.
const GRAPH_N = 2, GRAPH_STEP = 0.39, GRAPH_EDGE = 3.6;
const SPLIT_MIN = 8, BLOCK_MIN_GAIN = 0.0007;
const sliceTokens = (t, a, b) => ({ len: t.len.slice(a, b), dist: t.dist.slice(a, b) });

/** Blocks [{tokens, ps, pe}] for raw[s, e) from the tokens `tk` of the whole: split, each block re-optimized; and bits. */
function splitAndRefine(g, raw, s, e, tk, o, ws, cache, patience) {
  const T = tk.len.length, pos = new Uint32Array(T + 1);
  for (let i = 0; i < T; i++) pos[i + 1] = pos[i] + (tk.dist[i] ? tk.len[i] : 1);
  const splits = o.maxBlocks > 1 ? splitPoints(tk, pos, o.maxBlocks) : [];
  const blocks = [];
  let total = 0;
  for (let i = 0; i <= splits.length; i++) {
    const a = i === 0 ? 0 : splits[i - 1], b = i === splits.length ? T : splits[i];
    const key = (s + pos[a]) * 4294967296 + s + pos[b];
    const share = ws.meter.work + Math.max(0, ws.meter.limit - ws.meter.work) * (pos[b] - pos[a]) / (pos[T] - pos[a]);
    const r = cache.get(key) ?? optimizeRange(g, raw, s + pos[a], s + pos[b], splits.length ? o.blockIterations : 0, sliceTokens(tk, a, b), ws, o.seed, patience, BLOCK_MIN_GAIN, share);
    cache.set(key, r);
    blocks.push({ tokens: r.tokens, ps: s + pos[a], pe: s + pos[b] });
    total += r.bits;
  }
  return { blocks, bits: total };
}

const joinTokens = (blocks) => {
  let n = 0;
  for (const b of blocks) n += b.tokens.len.length;
  const len = new Uint16Array(n), dist = new Uint16Array(n);
  for (let i = 0, at = 0; i < blocks.length; at += blocks[i].tokens.len.length, i++) {
    len.set(blocks[i].tokens.len, at);
    dist.set(blocks[i].tokens.dist, at);
  }
  return { len, dist };
};

/**
 * Blocks [{tokens, ps, pe}] for the segment raw[s, e): the whole optimized as one block, then split and each block
 * re-optimized; with o.rounds > 1 the blocks' tokens seed the next round's split, kept while it saves bits.
 */
function optimizeSegment(raw, s, e, o, ws) {
  const g = extractMatchGraph(raw, s, e, o), meter = ws.meter;
  meter.work += GRAPH_N * (e - s) + GRAPH_STEP * g.steps + GRAPH_EDGE * g.count;
  meter.limit = meter.work + meter.rate * (e - s) + meter.spare;
  meter.whole = meter.work + 0.6 * (meter.limit - meter.work);
  const whole = optimizeRange(g, raw, s, e, o.iterations, null, ws, o.seed, o.patience, o.minGain, ws.meter.whole);
  const cache = new Map();
  let best = splitAndRefine(g, raw, s, e, whole.tokens, o, ws, cache, o.blockPatience);
  if (whole.bits <= best.bits) best = { blocks: [{ tokens: whole.tokens, ps: s, pe: e }], bits: whole.bits };
  for (let round = 1; round < o.rounds && ws.meter.work < ws.meter.limit; round++) {
    const next = splitAndRefine(g, raw, s, e, joinTokens(best.blocks), o, ws, cache, 1);
    if (next.bits >= best.bits) break;
    best = next;
  }
  meter.spare = Math.max(0, meter.limit - meter.work);
  return best.blocks;
}
/** The smallest zlib stream found for raw: the optimal parser, or zlib -9 (default / filtered) when smaller. */
export function deflateOptimal(raw, opts = {}) {
  const n = raw.length;
  const o = {
    iterations: opts.iterations ?? (n <= 1_000_000 ? 12 : 8), maxBlocks: opts.maxBlocks ?? 15,
    blockIterations: opts.blockIterations ?? 5, segment: opts.segment ?? 1 << 20,
    stride: opts.stride ?? 0, bpp: opts.bpp ?? 0, depth: opts.depth, seed: opts.seed ?? 1, patience: opts.patience ?? Infinity, minGain: opts.minGain ?? 0, rounds: opts.rounds ?? 1, blockPatience: opts.blockPatience ?? Infinity,
  };
  const bw = new BitWriter(Math.max(1024, n >> 2));
  bw.writeBits(0x78, 8); bw.writeBits(0xda, 8);
  if (n === 0) writeBlock(bw, { len: new Uint16Array(0), dist: new Uint16Array(0) }, raw, 0, 0, true);
  const wsLen = Math.min(n, o.segment) + 1;
  const ws = { cost: new Float64Array(wsLen), bt: new Uint32Array(wsLen), meter: opts.meter ?? { work: 0, rate: Infinity, spare: 0 } };
  for (let s = 0; s < n; ) {
    const e = Math.min(n, s + o.segment), blocks = optimizeSegment(raw, s, e, o, ws);
    for (let i = 0; i < blocks.length; i++) writeBlock(bw, blocks[i].tokens, raw, blocks[i].ps, blocks[i].pe, e === n && i === blocks.length - 1);
    s = e;
  }
  bw.alignByte();
  const ad = adler32(raw);
  bw.writeBits(ad >>> 24, 8); bw.writeBits((ad >>> 16) & 255, 8); bw.writeBits((ad >>> 8) & 255, 8); bw.writeBits(ad & 255, 8);
  let best = bw.finish();
  if (opts.zlib !== false) {
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      const z = deflateSync(raw, { level: 9, memLevel: 9, strategy });
      if (z.length < best.length) best = new Uint8Array(z.buffer, z.byteOffset, z.length);
    }
  }
  return best;
}
