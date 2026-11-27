// PNG reading and writing: a decoder for the contest's input PNGs, the chunk writer (CRC-32), and the five row filters.
import { inflateSync } from 'node:zlib';

export const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

export function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

export function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

export function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Filters row `y` of `samples` (stride bytes a row, bpp bytes a pixel) by `type` into out[at, at + stride). */
export function filterRowInto(type, samples, y, stride, bpp, out, at) {
  const cur = y * stride;
  const prev = cur - stride;
  if (type === 0) {
    out.set(samples.subarray(cur, cur + stride), at);
  } else if (type === 1) {
    for (let i = 0; i < bpp; i++) out[at + i] = samples[cur + i];
    for (let i = bpp; i < stride; i++) out[at + i] = samples[cur + i] - samples[cur + i - bpp];
  } else if (type === 2) {
    if (y === 0) out.set(samples.subarray(cur, cur + stride), at);
    else for (let i = 0; i < stride; i++) out[at + i] = samples[cur + i] - samples[prev + i];
  } else if (type === 3) {
    if (y === 0) {
      for (let i = 0; i < bpp; i++) out[at + i] = samples[cur + i];
      for (let i = bpp; i < stride; i++) out[at + i] = samples[cur + i] - (samples[cur + i - bpp] >> 1);
    } else {
      for (let i = 0; i < bpp; i++) out[at + i] = samples[cur + i] - (samples[prev + i] >> 1);
      for (let i = bpp; i < stride; i++) out[at + i] = samples[cur + i] - ((samples[cur + i - bpp] + samples[prev + i]) >> 1);
    }
  } else {
    if (y === 0) {
      for (let i = 0; i < bpp; i++) out[at + i] = samples[cur + i];
      for (let i = bpp; i < stride; i++) out[at + i] = samples[cur + i] - samples[cur + i - bpp];
    } else {
      for (let i = 0; i < bpp; i++) out[at + i] = samples[cur + i] - samples[prev + i];
      for (let i = bpp; i < stride; i++) {
        const a = samples[cur + i - bpp];
        const b = samples[prev + i];
        const c = samples[prev + i - bpp];
        const p = a + b - c;
        const pa = p > a ? p - a : a - p;
        const pb = p > b ? p - b : b - p;
        const pc = p > c ? p - c : c - p;
        out[at + i] = samples[cur + i] - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
    }
  }
}

/** All five filterings of every row: Uint8Array(5 * height * stride), type t's row y at (t * height + y) * stride. */
export function allFiltered(samples, width, height, bpp) {
  const stride = width * bpp;
  const out = new Uint8Array(5 * height * stride);
  for (let t = 0; t < 5; t++) for (let y = 0; y < height; y++) filterRowInto(t, samples, y, stride, bpp, out, (t * height + y) * stride);
  return out;
}

/** The PNG raw data (each row behind its filter byte) for per-row filter `types`, from allFiltered's `all`. */
export function assemble(all, types, height, stride) {
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const t = types[y];
    const at = y * (stride + 1);
    raw[at] = t;
    raw.set(all.subarray((t * height + y) * stride, (t * height + y + 1) * stride), at + 1);
  }
  return raw;
}

/** A PNG file of `chunks`, each [type, data]. */
export function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

export function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/** The PNG of `form` ({colourType, plte, trns}) whose IDAT holds the zlib stream `idat`. */
export function encodePng(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte) chunks.push(['PLTE', form.plte]);
  if (form.trns) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** Decodes an 8-bit non-interlaced PNG to {width, height, rgba}. */
export function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let ct = 6;
  let plte = null;
  let trns = null;
  const idat = [];
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      width = view.getUint32(at - 12 - len + 8);
      height = view.getUint32(at - 12 - len + 12);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('only 8-bit non-interlaced PNGs are read');
      ct = data[9];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const bpp = CHANNELS[ct];
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const src = y * (stride + 1);
    const ft = raw[src];
    const o = y * stride;
    const p = o - stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + 1 + i];
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = ft === 0 ? x : ft === 1 ? x + a : ft === 2 ? x + b : ft === 3 ? x + ((a + b) >> 1) : x + paeth(a, b, c);
    }
  }
  const n = width * height;
  if (ct === 6) return { width, height, rgba: samples };
  const rgba = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (ct === 2) {
      const r = samples[i * 3], g = samples[i * 3 + 1], b = samples[i * 3 + 2];
      rgba[d] = r; rgba[d + 1] = g; rgba[d + 2] = b;
      rgba[d + 3] = trns && trns[1] === r && trns[3] === g && trns[5] === b ? 0 : 255;
    } else if (ct === 0) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = trns && trns[1] === g ? 0 : 255;
    } else if (ct === 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i * 2];
      rgba[d + 3] = samples[i * 2 + 1];
    } else {
      const e = samples[i];
      rgba[d] = plte[e * 3]; rgba[d + 1] = plte[e * 3 + 1]; rgba[d + 2] = plte[e * 3 + 2];
      rgba[d + 3] = trns && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}
