// Exact colour-type analysis: which lossless forms (colour type, samples, PLTE, tRNS) an RGBA image can be written in.

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/** {opaque, grey, colours: null | [{r,g,b,a,word,count}]} (colours when at most 256, in first-seen order). */
export function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const keys = new Uint32Array(257);
  const counts = new Uint32Array(257);
  let size = 0;
  let many = false;
  let last = -1;
  let lastIdx = -1;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      if (c === last) {
        counts[lastIdx]++;
        continue;
      }
      let k = 0;
      while (k < size && keys[k] !== c) k++;
      if (k === size) {
        if (size === 256) {
          many = true;
          continue;
        }
        keys[size++] = c;
      }
      counts[k]++;
      last = c;
      lastIdx = k;
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (let k = 0; k < size; k++) {
      const b = new Uint8Array(Uint32Array.of(keys[k]).buffer);
      colours.push({ r: b[0], g: b[1], b: b[2], a: b[3], word: keys[k], count: counts[k], id: k });
    }
  }
  return { opaque, grey, colours, u32 };
}

/** The single fully transparent value usable as a tRNS key (grey value or 0xRRGGBB), or null. */
export function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

export function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    out[s] = rgba[d];
    if (ct === 4) out[s + 1] = rgba[d + 3];
    else if (ct === 2) {
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;

/** Co-occurrence weights of horizontally and vertically neighbouring colours (by colour id). */
function adjacency(ids, width, height, k) {
  const w = new Float64Array(k * k);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const c = ids[row + x];
      if (x > 0) {
        const l = ids[row + x - 1];
        if (l !== c) {
          w[c * k + l]++;
          w[l * k + c]++;
        }
      }
      if (y > 0) {
        const u = ids[row + x - width];
        if (u !== c) {
          w[c * k + u] += 0.5;
          w[u * k + c] += 0.5;
        }
      }
    }
  }
  return w;
}

/** A path through the colours of `group` maximising the summed weight of neighbours in the order: greedy, then 2-opt. */
function tspOrder(group, w, k) {
  if (group.length <= 2) return group.slice();
  const start = group.reduce((best, c) => (c.count > best.count ? c : best), group[0]);
  const left = new Set(group);
  left.delete(start);
  const path = [start];
  let head = start;
  let tail = start;
  while (left.size > 0) {
    let best = null;
    let bestW = -1;
    let atTail = true;
    for (const c of left) {
      const wt = w[tail.id * k + c.id];
      const wh = w[head.id * k + c.id];
      if (wt > bestW || (wt === bestW && c.count > best.count)) {
        best = c;
        bestW = wt;
        atTail = true;
      }
      if (wh > bestW) {
        best = c;
        bestW = wh;
        atTail = false;
      }
    }
    left.delete(best);
    if (atTail) {
      path.push(best);
      tail = best;
    } else {
      path.unshift(best);
      head = best;
    }
  }
  const n = path.length;
  const W = (a, b) => w[path[a].id * k + path[b].id];
  for (let pass = 0; pass < 8; pass++) {
    let improved = false;
    for (let i = 0; i < n - 1; i++) {
      for (let j = i + 2; j < n; j++) {
        const before = (i > 0 ? W(i - 1, i) : 0) + (j < n - 1 ? W(j, j + 1) : 0);
        const after = (i > 0 ? W(i - 1, j) : 0) + (j < n - 1 ? W(i, j + 1) : 0);
        if (after > before + 1e-9) {
          for (let a = i, b = j; a < b; a++, b--) {
            const t = path[a];
            path[a] = path[b];
            path[b] = t;
          }
          improved = true;
        }
      }
    }
    if (!improved) break;
  }
  if (lum(path[0]) > lum(path[n - 1])) path.reverse();
  return path;
}

/** Orders the colours: transparent entries first (alpha ascending), then the opaque ones by `order`. */
function paletteOrder(colours, order, w, k) {
  const transparent = colours.filter((c) => c.a !== 255);
  const opaque = colours.filter((c) => c.a === 255);
  const byWord = (x, y) => x.word - y.word;
  transparent.sort((x, y) => x.a - y.a || lum(x) - lum(y) || byWord(x, y));
  let rest;
  if (order === 'count') rest = opaque.slice().sort((x, y) => y.count - x.count || byWord(x, y));
  else if (order === 'luminance') rest = opaque.slice().sort((x, y) => lum(x) - lum(y) || byWord(x, y));
  else if (order === 'seen') rest = opaque.slice().sort((x, y) => x.id - y.id);
  else rest = tspOrder(opaque, w, k);
  return transparent.concat(rest);
}

function paletteForm(colours, ids, order, w, label) {
  const k = colours.length;
  const entries = paletteOrder(colours, order, w, k);
  const map = new Uint8Array(k);
  const plte = new Uint8Array(k * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    map[c.id] = i;
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const samples = new Uint8Array(ids.length);
  for (let i = 0; i < ids.length; i++) samples[i] = map[ids[i]];
  return { label, colourType: 3, bpp: 1, samples, plte, trns };
}

/** The bytes a form's PLTE and tRNS chunks add to its file. */
export const chunkBytes = (form) => (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);

/** Every lossless form worth trying for the image: [{label, colourType, bpp, samples, plte, trns}]. */
export function formsOf(rgba, width, height) {
  const { opaque, grey, colours, u32 } = analyse(rgba);
  const forms = [];
  const key = opaque ? null : transparentKey(rgba, grey);
  if (colours !== null && !(grey && (opaque || key !== null))) {
    const k = colours.length;
    const idOf = new Map(colours.map((c) => [c.word, c.id]));
    const ids = new Uint8Array(u32.length);
    let last = -1;
    let lastId = 0;
    for (let i = 0; i < u32.length; i++) {
      const c = u32[i];
      if (c !== last) {
        last = c;
        lastId = idOf.get(c);
      }
      ids[i] = lastId;
    }
    const w = adjacency(ids, width, height, k);
    for (const order of ['count', 'luminance', 'tsp', 'seen']) forms.push(paletteForm(colours, ids, order, w, 'plte-' + order));
  }
  if (colours === null || grey) {
    let ct;
    let trns = null;
    if (grey) {
      ct = opaque || key !== null ? 0 : 4;
      if (key !== null) trns = Uint8Array.of(0, key);
    } else {
      ct = opaque || key !== null ? 2 : 6;
      if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
    const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
    forms.push({ label: 'ct' + ct, colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  }
  return forms;
}
