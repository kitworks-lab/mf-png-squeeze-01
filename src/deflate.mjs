// Zopfli-class zlib encoder: iterated shortest-path LZ77 over a cached match graph, block splitting, exact block choice.
import { deflateSync, constants } from 'node:zlib';
import { LEN_SYM, LEN_EXTRA, DIST_SYM, DIST_EXTRA, FIXED_LL, FIXED_DL, BitWriter, countFreqs, calcBlockBits, buildCodeLengths, writeBlock } from './huffman.mjs';
import { extractMatchGraph } from './match.mjs';
import { adler32 } from './png.mjs';

function modelOf(llBits, dBits) {
  const m = { lit: new Float64Array(256), len: new Float64Array(259), dist: new Float64Array(30) };
  for (let s = 0; s < 256; s++) m.lit[s] = llBits[s];
  for (let l = 3; l <= 258; l++) m.len[l] = llBits[257 + LEN_SYM[l]] + LEN_EXTRA[LEN_SYM[l]];
  for (let d = 0; d < 30; d++) m.dist[d] = dBits[d] + DIST_EXTRA[d];
  return m;
}
const FIXED_MODEL = modelOf(FIXED_LL, FIXED_DL);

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

/** Shortest path over raw[ps, pe) under model m; returns tokens {len, dist} (dist 0: literal byte len). */
function parse(g, raw, ps, pe, m, ws) {
  const n = pe - ps, gs = g.start, off = g.offset, el = g.len, ed = g.dist;
  const { cost, bl, bd } = ws, lit = m.lit, lenC = m.len, distC = m.dist;
  cost.fill(Infinity, 0, n + 1);
  cost[0] = 0;
  for (let i = ps, prevMax = 0; i < pe; i++) {
    const k = i - ps, c = cost[k], lim = pe - i;
    const t = c + lit[raw[i]];
    if (t < cost[k + 1]) { cost[k + 1] = t; bl[k + 1] = 1; bd[k + 1] = 0; }
    let prev = 2;
    for (let e = off[i - gs], e1 = off[i - gs + 1]; e < e1 && prev < lim; e++) {
      const L = el[e] < lim ? el[e] : lim;
      if (L <= prev) continue;
      const D = ed[e], dc = c + distC[DIST_SYM[D]];
      for (let l = prev + 1; l <= L; l++) {
        const v = dc + lenC[l];
        if (v < cost[k + l]) { cost[k + l] = v; bl[k + l] = l; bd[k + l] = D; }
      }
      prev = L;
    }
    if (prev === 258 && prevMax === 258) i += 257;
    prevMax = prev;
  }
  let cnt = 0;
  for (let j = n; j > 0; j -= bl[j]) cnt++;
  const tl = new Uint16Array(cnt), td = new Uint16Array(cnt);
  for (let j = n, t = cnt; j > 0; j -= bl[j]) {
    t--;
    if (bd[j]) { tl[t] = bl[j]; td[t] = bd[j]; } else tl[t] = raw[ps + j - 1];
  }
  return { len: tl, dist: td };
}

function randomize(freq, rng) {
  for (let i = 0; i < freq.length; i++) {
    rng.s = (Math.imul(rng.s, 1103515245) + 12345) >>> 0;
    if (((rng.s >>> 8) % 3) === 0) { rng.s = (Math.imul(rng.s, 1103515245) + 12345) >>> 0; freq[i] = freq[(rng.s >>> 8) % freq.length]; }
  }
}

/** Iterated cost-model refinement on raw[ps, pe): the tokens with the smallest exact single-block size. */
function optimizeRange(g, raw, ps, pe, iterations, init, ws) {
  let best = null;
  const consider = (tokens) => {
    const f = countFreqs(tokens), bits = calcBlockBits(f.lit, f.dist, pe - ps, 1);
    if (!best || bits < best.bits) best = { tokens, bits, lit: f.lit, dist: f.dist };
    return { f, bits };
  };
  let { f } = consider(init ?? parse(g, raw, ps, pe, FIXED_MODEL, ws));
  let sl = Float64Array.from(f.lit), sd = Float64Array.from(f.dist), last = -1;
  const rng = { s: 1 };
  for (let it = 0; it < iterations; it++) {
    const r = consider(parse(g, raw, ps, pe, modelOf(entropyBits(sl), entropyBits(sd)), ws));
    if (it > 3 && r.bits === last) {
      sl = Float64Array.from(best.lit); sd = Float64Array.from(best.dist);
      randomize(sl, rng); randomize(sd, rng);
      sl[256] = 1;
    } else {
      for (let i = 0; i < 286; i++) sl[i] = r.f.lit[i] + 0.5 * sl[i];
      for (let i = 0; i < 30; i++) sd[i] = r.f.dist[i] + 0.5 * sd[i];
    }
    last = r.bits;
  }
  consider(parse(g, raw, ps, pe, modelOf(huffBits(best.lit), huffBits(best.dist)), ws));
  return best;
}

function rangeBits(tokens, pos, a, b) {
  const lit = new Uint32Array(286), dist = new Uint32Array(30), tl = tokens.len, td = tokens.dist;
  for (let i = a; i < b; i++) {
    const d = td[i];
    if (d === 0) lit[tl[i]]++;
    else { lit[257 + LEN_SYM[tl[i]]]++; dist[DIST_SYM[d]]++; }
  }
  lit[256] = 1;
  return calcBlockBits(lit, dist, pos[b] - pos[a], 1);
}

function findMinimum(f, start, end) {
  let pos = start, lastBest = Infinity;
  const p = new Int32Array(9), vp = new Float64Array(9);
  while (end - start > 9) {
    let bi = 0;
    for (let i = 0; i < 9; i++) {
      p[i] = start + (i + 1) * Math.floor((end - start) / 10);
      vp[i] = f(p[i]);
      if (vp[i] < vp[bi]) bi = i;
    }
    if (vp[bi] > lastBest) break;
    start = bi === 0 ? start : p[bi - 1];
    end = bi === 8 ? end : p[bi + 1];
    pos = p[bi]; lastBest = vp[bi];
  }
  if (end - start <= 9) for (let i = start; i < end; i++) { const v = f(i); if (v < lastBest) { lastBest = v; pos = i; } }
  return [pos, lastBest];
}

/** Token indices splitting `tokens` into at most maxBlocks blocks, each split strictly saving bits. */
function splitPoints(tokens, pos, maxBlocks) {
  const T = tokens.len.length, splits = [], done = new Set();
  let a = 0, b = T;
  while (splits.length + 1 < maxBlocks) {
    if (b - a < 10) done.add(a);
    else {
      const [m, v] = findMinimum((x) => rangeBits(tokens, pos, a, x) + rangeBits(tokens, pos, x, b), a + 1, b);
      if (m <= a || m >= b || v >= rangeBits(tokens, pos, a, b) - 8) done.add(a);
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

const sliceTokens = (t, a, b) => ({ len: t.len.slice(a, b), dist: t.dist.slice(a, b) });

/** Blocks [{tokens, ps, pe}] for the segment raw[s, e). */
function optimizeSegment(raw, s, e, o, ws) {
  const g = extractMatchGraph(raw, s, e, o);
  const whole = optimizeRange(g, raw, s, e, o.iterations, null, ws);
  const tk = whole.tokens, T = tk.len.length, pos = new Uint32Array(T + 1);
  for (let i = 0; i < T; i++) pos[i + 1] = pos[i] + (tk.dist[i] ? tk.len[i] : 1);
  const splits = o.maxBlocks > 1 ? splitPoints(tk, pos, o.maxBlocks) : [];
  if (!splits.length) return [{ tokens: tk, ps: s, pe: e }];
  const blocks = [];
  let total = 0;
  for (let i = 0; i <= splits.length; i++) {
    const a = i === 0 ? 0 : splits[i - 1], b = i === splits.length ? T : splits[i];
    const r = optimizeRange(g, raw, s + pos[a], s + pos[b], o.blockIterations, sliceTokens(tk, a, b), ws);
    blocks.push({ tokens: r.tokens, ps: s + pos[a], pe: s + pos[b] });
    total += r.bits;
  }
  return total < whole.bits ? blocks : [{ tokens: tk, ps: s, pe: e }];
}

/** The smallest zlib stream found for raw: the optimal parser, or zlib -9 (default / filtered) when smaller. */
export function deflateOptimal(raw, opts = {}) {
  const n = raw.length;
  const o = {
    iterations: opts.iterations ?? (n <= 1_000_000 ? 12 : 8), maxBlocks: opts.maxBlocks ?? 15,
    blockIterations: opts.blockIterations ?? 5, segment: opts.segment ?? 1 << 20,
    stride: opts.stride ?? 0, bpp: opts.bpp ?? 0, chain3: opts.chain3, chain4: opts.chain4,
  };
  const bw = new BitWriter(Math.max(1024, n >> 2));
  bw.writeBits(0x78, 8); bw.writeBits(0xda, 8);
  if (n === 0) writeBlock(bw, { len: new Uint16Array(0), dist: new Uint16Array(0) }, raw, 0, 0, true);
  const wsLen = Math.min(n, o.segment) + 1;
  const ws = { cost: new Float64Array(wsLen), bl: new Uint16Array(wsLen), bd: new Uint16Array(wsLen) };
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