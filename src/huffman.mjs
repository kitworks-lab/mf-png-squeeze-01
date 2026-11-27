// RFC 1951 tables, bit writer, length-limited Huffman (package-merge), code-length RLE and exact block selection.
export const LEN_BASE = Uint16Array.of(3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258);
export const LEN_EXTRA = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0);
export const DIST_BASE = Uint16Array.of(1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577);
export const DIST_EXTRA = Uint8Array.of(0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13);
export const LEN_SYM = new Uint8Array(259);
for (let s = 0; s < 28; s++) for (let l = LEN_BASE[s]; l < LEN_BASE[s + 1]; l++) LEN_SYM[l] = s;
LEN_SYM[258] = 28;
export const DIST_SYM = new Uint8Array(32769);
for (let s = 0; s < 30; s++) for (let d = DIST_BASE[s]; d < (s < 29 ? DIST_BASE[s + 1] : 32769); d++) DIST_SYM[d] = s;
export const distSymOf = (d) => DIST_SYM[d];
const CL_ORDER = Uint8Array.of(16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15);
const CL_EXB = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 3, 7);
export const FIXED_LL = new Uint8Array(288).fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280, 288);
export const FIXED_DL = new Uint8Array(30).fill(5);

export class BitWriter {
  constructor(cap = 1 << 16) { this.buf = new Uint8Array(cap); this.pos = 0; this.acc = 0; this.n = 0; }
  grow(k) {
    if (this.pos + k <= this.buf.length) return;
    const b = new Uint8Array(Math.max(this.buf.length * 2, this.pos + k));
    b.set(this.buf.subarray(0, this.pos));
    this.buf = b;
  }
  writeBits(val, n) {
    this.acc |= val << this.n;
    this.n += n;
    if (this.n >= 8) {
      if (this.pos + 4 > this.buf.length) this.grow(4);
      do { this.buf[this.pos++] = this.acc & 255; this.acc >>>= 8; this.n -= 8; } while (this.n >= 8);
    }
  }
  alignByte() { if (this.n > 0) this.writeBits(0, 8 - this.n); }
  writeBytes(bytes) { this.alignByte(); this.grow(bytes.length); this.buf.set(bytes, this.pos); this.pos += bytes.length; }
  finish() { this.alignByte(); return this.buf.slice(0, this.pos); }
}

const PM_KEY = new Float64Array(320), PM_SYM = new Uint16Array(320), PM_W = new Float64Array(16 * 640), PM_F = new Uint8Array(16 * 640);

/** Optimal length-limited code lengths (package-merge). A lone symbol gets a length-1 partner so every code is complete. */
export function buildCodeLengths(freqs, maxBits) {
  const out = new Uint8Array(freqs.length), SY = freqs.length <= 320 ? PM_SYM : new Uint16Array(freqs.length);
  let n = 0, intKeys = true;
  for (let i = 0; i < freqs.length; i++) {
    const v = freqs[i];
    if (v > 0) { SY[n++] = i; if (!(v <= 2 ** 40 && Number.isInteger(v))) intKeys = false; }
  }
  if (n === 0) return out;
  if (n === 1) { out[SY[0]] = 1; out[SY[0] === 0 ? 1 : 0] = 1; return out; }
  let syms;
  if (intKeys && freqs.length <= 320) {
    const key = PM_KEY.subarray(0, n);
    for (let i = 0; i < n; i++) key[i] = freqs[SY[i]] * 512 + SY[i];
    key.sort();
    for (let i = 0; i < n; i++) SY[i] = key[i] % 512;
    syms = SY;
  } else syms = Array.from(SY.subarray(0, n)).sort((x, y) => freqs[x] - freqs[y] || x - y);
  if (huffmanLengths(freqs, syms, n, out) <= maxBits) return out;
  out.fill(0);
  const big = 2 * n > 640, W = big ? new Float64Array(maxBits * 2 * n) : PM_W, F = big ? new Uint8Array(maxBits * 2 * n) : PM_F, S = big ? 2 * n : 640;
  for (let i = 0; i < n; i++) { W[i] = freqs[syms[i]]; F[i] = 1; }
  for (let lv = 1, pl = n; lv < maxBits; lv++) {
    const np = pl >> 1, m = n + np, po = (lv - 1) * S, co = lv * S;
    for (let a = 0, b = 0, k = 0; k < m; k++) {
      const pw = b < np ? W[po + 2 * b] + W[po + 2 * b + 1] : Infinity;
      if (a < n && W[a] <= pw) { W[co + k] = W[a++]; F[co + k] = 1; } else { W[co + k] = pw; F[co + k] = 0; b++; }
    }
    pl = m;
  }
  for (let lv = maxBits - 1, take = 2 * n - 2; lv >= 0; lv--) {
    const fo = lv * S;
    let leaves = 0;
    for (let i = 0; i < take; i++) leaves += F[fo + i];
    for (let i = 0; i < leaves; i++) out[syms[i]]++;
    take = 2 * (take - leaves);
  }
  return out;
}

const HF_W = new Float64Array(640), HF_P = new Int32Array(640), HF_D = new Uint8Array(640);
/**
 * Unlimited Huffman code lengths of syms[0..n) (ascending by (frequency, symbol)) into out by the two-queue method;
 * returns the longest. Where it is within the limit it is optimal, so package-merge (which ties alike) is not needed.
 */
function huffmanLengths(freqs, syms, n, out) {
  const W = n <= 320 ? HF_W : new Float64Array(2 * n), P = n <= 320 ? HF_P : new Int32Array(2 * n), Dp = n <= 320 ? HF_D : new Uint8Array(2 * n);
  for (let i = 0; i < n; i++) W[i] = freqs[syms[i]];
  let a = 0, b = n, m = n;
  const take = () => (a < n && (b >= m || W[a] <= W[b]) ? a++ : b++);
  while (m < 2 * n - 1) {
    const x = take(), y = take();
    W[m] = W[x] + W[y]; P[x] = m; P[y] = m; m++;
  }
  Dp[m - 1] = 0;
  let longest = 0;
  for (let i = m - 2; i >= 0; i--) {
    Dp[i] = Dp[P[i]] + 1;
    if (i < n) { out[syms[i]] = Dp[i]; if (Dp[i] > longest) longest = Dp[i]; }
  }
  return longest;
}

/** Canonical RFC 1951 codes, bit-reversed for LSB-first writing. */
export function buildCanonicalCodes(lengths) {
  const count = new Uint16Array(16), next = new Uint16Array(16), codes = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) count[lengths[i]]++;
  for (let b = 1, code = 0; b < 16; b++) { code = (code + count[b - 1]) << 1; next[b] = code; }
  for (let i = 0; i < lengths.length; i++) {
    const len = lengths[i];
    if (!len) continue;
    let c = next[len]++, r = 0;
    for (let k = 0; k < len; k++) { r = (r << 1) | (c & 1); c >>= 1; }
    codes[i] = r;
  }
  return codes;
}

/** Zopfli's OptimizeHuffmanForRle on a copy of `counts`. */
export function optimizeHuffmanForRle(counts) {
  const c = Float64Array.from(counts);
  let length = c.length;
  while (length > 0 && c[length - 1] === 0) length--;
  if (length === 0) return c;
  const good = new Uint8Array(length);
  for (let i = 0, sym = c[0], stride = 0; i <= length; i++) {
    if (i === length || c[i] !== sym) {
      if ((sym === 0 && stride >= 5) || (sym !== 0 && stride >= 7)) for (let k = 0; k < stride; k++) good[i - k - 1] = 1;
      stride = 1;
      if (i !== length) sym = c[i];
    } else stride++;
  }
  for (let i = 0, stride = 0, sum = 0, limit = c[0]; i <= length; i++) {
    if (i === length || good[i] || Math.abs(c[i] - limit) >= 4) {
      if (stride >= 4 || (stride >= 3 && sum === 0)) {
        const v = sum === 0 ? 0 : Math.max(1, Math.floor((sum + (stride >> 1)) / stride));
        for (let k = 0; k < stride; k++) c[i - k - 1] = v;
      }
      stride = 0; sum = 0;
      limit = i < length - 3 ? Math.floor((c[i] + c[i + 1] + c[i + 2] + c[i + 3] + 2) / 4) : i < length ? c[i] : 0;
    }
    stride++;
    if (i !== length) sum += c[i];
  }
  return c;
}

function rleGreedy(seq, n, flags, syms, exts) {
  let k = 0;
  for (let i = 0; i < n; ) {
    const v = seq[i];
    let r = 1;
    while (i + r < n && seq[i + r] === v) r++;
    i += r;
    if (v === 0) {
      if (flags & 4) while (r >= 11) { const c = Math.min(r, 138); syms[k] = 18; exts[k++] = c - 11; r -= c; }
      if (flags & 2) while (r >= 3) { const c = Math.min(r, 10); syms[k] = 17; exts[k++] = c - 3; r -= c; }
    }
    if ((flags & 1) && r >= 4) {
      syms[k] = v; exts[k++] = 0; r--;
      while (r >= 3) { const c = Math.min(r, 6); syms[k] = 16; exts[k++] = c - 3; r -= c; }
    }
    while (r-- > 0) { syms[k] = v; exts[k++] = 0; }
  }
  return k;
}

function rleDP(seq, n, cl, syms, exts) {
  const cost = new Float64Array(19), best = new Float64Array(n + 1).fill(Infinity);
  const fromS = new Uint8Array(n + 1), fromC = new Uint8Array(n + 1), run = new Uint16Array(n + 1);
  for (let s = 0; s < 19; s++) cost[s] = (cl[s] || 9) + CL_EXB[s];
  for (let i = n - 1; i >= 0; i--) run[i] = i + 1 < n && seq[i + 1] === seq[i] ? run[i + 1] + 1 : 1;
  best[0] = 0;
  const relax = (j, c, s, len) => { if (c < best[j]) { best[j] = c; fromS[j] = s; fromC[j] = len; } };
  for (let i = 0; i < n; i++) {
    const b = best[i], v = seq[i], r = run[i];
    relax(i + 1, b + cost[v], v, 1);
    if (v === 0) {
      for (let c = 3; c <= Math.min(10, r); c++) relax(i + c, b + cost[17], 17, c);
      for (let c = 11; c <= Math.min(138, r); c++) relax(i + c, b + cost[18], 18, c);
    }
    if (i > 0 && seq[i - 1] === v) for (let c = 3; c <= Math.min(6, r); c++) relax(i + c, b + cost[16], 16, c);
  }
  let k = 0;
  for (let j = n; j > 0; j -= fromC[j]) k++;
  for (let j = n, t = k; j > 0; j -= fromC[j]) {
    const s = fromS[j];
    syms[--t] = s;
    exts[t] = s === 18 ? fromC[j] - 11 : s >= 16 ? fromC[j] - 3 : 0;
  }
  return k;
}

function evalEnc(syms, exts, k) {
  const f = new Uint32Array(19);
  for (let i = 0; i < k; i++) f[syms[i]]++;
  const clLens = buildCodeLengths(f, 7);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 14 + 3 * hclen;
  for (let s = 0; s < 19; s++) bits += f[s] * (clLens[s] + CL_EXB[s]);
  return { syms: syms.slice(0, k), exts: exts.slice(0, k), count: k, clLens, hclen, bits };
}

/** Best code-length encoding found (8 greedy RLE variants, then DP refinement when effort >= 2): header bits excl. BTYPE. */
export function encodeCodeLengths(litLenLengths, distLengths, effort = 2) {
  let hlit = 286, hdist = 30;
  while (hlit > 257 && litLenLengths[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const n = hlit + hdist, seq = new Uint8Array(n);
  seq.set(litLenLengths.subarray(0, hlit));
  seq.set(distLengths.subarray(0, hdist), hlit);
  const syms = new Uint8Array(n), exts = new Uint8Array(n);
  let best = null;
  for (let flags = effort > 0 ? 0 : 7; flags < 8; flags++) {
    const e = evalEnc(syms, exts, rleGreedy(seq, n, flags, syms, exts));
    if (!best || e.bits < best.bits) best = e;
  }
  for (let r = 0, cl = best.clLens; effort >= 2 && r < 3; r++) {
    const e = evalEnc(syms, exts, rleDP(seq, n, cl, syms, exts));
    if (e.bits < best.bits) best = e;
    cl = e.clLens;
  }
  best.hlit = hlit; best.hdist = hdist;
  return best;
}

/** Litlen (286) and dist (30) frequencies of `tokens` ({len, dist}: dist 0 means literal byte len); EOB counted once. */
export function countFreqs(tokens) {
  const lit = new Uint32Array(286), dist = new Uint32Array(30), tl = tokens.len, td = tokens.dist;
  for (let i = 0; i < tl.length; i++) {
    const d = td[i];
    if (d === 0) lit[tl[i]]++;
    else { lit[257 + LEN_SYM[tl[i]]]++; dist[DIST_SYM[d]]++; }
  }
  lit[256] = 1;
  return { lit, dist };
}

function dataBits(lit, dist, ll, dl) {
  let bits = 0;
  for (let s = 0; s < 286; s++) if (lit[s]) bits += lit[s] * (ll[s] + (s > 256 ? LEN_EXTRA[s - 257] : 0));
  for (let s = 0; s < 30; s++) if (dist[s]) bits += dist[s] * (dl[s] + DIST_EXTRA[s]);
  return bits;
}

function dynPlan(lit, dist, smooth, effort) {
  const ll = buildCodeLengths(smooth ? optimizeHuffmanForRle(lit) : lit, 15);
  const dl = buildCodeLengths(smooth ? optimizeHuffmanForRle(dist) : dist, 15);
  const enc = encodeCodeLengths(ll, dl, effort);
  return { type: 2, ll, dl, enc, bits: 3 + enc.bits + dataBits(lit, dist, ll, dl) };
}

function storedBits(rawLen, bitOff) {
  const chunks = Math.max(1, Math.ceil(rawLen / 65535));
  return 3 + ((8 - ((bitOff + 3) & 7)) & 7) + 32 + (chunks - 1) * 40 + 8 * rawLen;
}

/** Exact tree + data bits of the better dynamic encoding (raw or RLE-smoothed counts). */
export function measureTreeAndDataBits(litFreq, distFreq, effort = 1) {
  return Math.min(dynPlan(litFreq, distFreq, false, effort).bits, dynPlan(litFreq, distFreq, true, effort).bits) - 3;
}

function choosePlan(lit, dist, rawLen, bitOff, effort) {
  let best = { type: 1, ll: FIXED_LL, dl: FIXED_DL, bits: 3 + dataBits(lit, dist, FIXED_LL, FIXED_DL) };
  const st = storedBits(rawLen, bitOff);
  if (st < best.bits) best = { type: 0, bits: st };
  for (const smooth of [false, true]) {
    const p = dynPlan(lit, dist, smooth, effort);
    if (p.bits < best.bits) best = p;
  }
  return best;
}

/** Smallest exact block size in bits (header included) over dynamic raw/smoothed, fixed and stored. */
export function calcBlockBits(litFreq, distFreq, rawLen, effort = 1) {
  return choosePlan(litFreq, distFreq, rawLen, 0, effort).bits;
}

const FIXED_LC = buildCanonicalCodes(FIXED_LL), FIXED_DC = buildCanonicalCodes(FIXED_DL);

/** Emits the smallest valid block for tokens covering raw[rawStart, rawEnd); returns its bit count. */
export function writeBlock(bw, tokens, raw, rawStart, rawEnd, isFinal) {
  const { lit, dist } = countFreqs(tokens);
  const plan = choosePlan(lit, dist, rawEnd - rawStart, bw.n, 2);
  const fin = isFinal ? 1 : 0;
  if (plan.type === 0) {
    let at = rawStart;
    do {
      const len = Math.min(65535, rawEnd - at);
      bw.writeBits(at + len >= rawEnd ? fin : 0, 1); bw.writeBits(0, 2); bw.alignByte();
      bw.writeBits(len, 16); bw.writeBits(len ^ 0xffff, 16);
      bw.writeBytes(raw.subarray(at, at + len));
      at += len;
    } while (at < rawEnd);
    return plan.bits;
  }
  bw.writeBits(fin, 1); bw.writeBits(plan.type, 2);
  let lc = FIXED_LC, dc = FIXED_DC;
  const { ll, dl } = plan;
  if (plan.type === 2) {
    const e = plan.enc, clc = buildCanonicalCodes(e.clLens);
    lc = buildCanonicalCodes(ll); dc = buildCanonicalCodes(dl);
    bw.writeBits(e.hlit - 257, 5); bw.writeBits(e.hdist - 1, 5); bw.writeBits(e.hclen - 4, 4);
    for (let i = 0; i < e.hclen; i++) bw.writeBits(e.clLens[CL_ORDER[i]], 3);
    for (let i = 0; i < e.count; i++) {
      const s = e.syms[i];
      bw.writeBits(clc[s], e.clLens[s]);
      if (s >= 16) bw.writeBits(e.exts[i], CL_EXB[s]);
    }
  }
  const tl = tokens.len, td = tokens.dist;
  for (let i = 0; i < tl.length; i++) {
    const d = td[i], l = tl[i];
    if (d === 0) { bw.writeBits(lc[l], ll[l]); continue; }
    const s = LEN_SYM[l], ds = DIST_SYM[d];
    bw.writeBits(lc[257 + s], ll[257 + s]);
    if (LEN_EXTRA[s]) bw.writeBits(l - LEN_BASE[s], LEN_EXTRA[s]);
    bw.writeBits(dc[ds], dl[ds]);
    if (DIST_EXTRA[ds]) bw.writeBits(d - DIST_BASE[ds], DIST_EXTRA[ds]);
  }
  bw.writeBits(lc[256], ll[256]);
  return plan.bits;
}