// Squeezes each screenshot (/input/<id>/image.png) into the smallest PNG found (/output/<id>/image.png): every lossless
// form of the image (palette orders, grey, RGB, alpha) screened with fixed, duplicate-row, brute-force and edge filters
// by zlib, the best written by the optimal-parsing deflate under a work-count budget. Deterministic: no clock, no randomness.
// No static import: it runs alike as CommonJS (a package.json above it saying so) or as an ES module.
const { mkdirSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { deflateSync } = require('node:zlib');

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const PALETTE_ORDERS = new Set(['plte-count', 'plte-luminance', 'plte-tsp', 'plte-seen']);
// Edge filters: 24-row strips (fixed types and pairs) by zlib -8, then 4-row blocks near type changes refined by zlib -6.
// A form whose unfiltered zlib size passes a tenth of its filtered bytes (noisy wallpaper, photos) gets the cheaper edge;
// past a quarter (mostly noise), strips by zlib -4 alone.
const EDGE = { refine: { rows: 24, level: 8, extra: ['pairs'], fixed: [0, 1, 2, 4] }, rows: 4, ahead: 8, level: 6, passes: 1, near: 8 };
const EDGE_FAST = { refine: { rows: 24, level: 6, extra: ['pairs'], fixed: [0, 2, 3, 4] }, rows: 4, ahead: 8, level: 4, passes: 1, near: 8 };
const STRIPS_NOISE = { rows: 24, level: 4, extra: ['pairs'], fixed: [0, 2, 3, 4] };
// Every candidate is weighed by zlib -6, the smallest wins (zlib -9 picks the same nearly always, at twice the time). Edge
// on one palette order only (the best by zlib -6), on grey only when brute force barely beats the unfiltered rows.
const GREY_EDGE = 0.98;
// Deflate effort, budgeted by deterministic work counts (never the clock): the set's modeled time (MODEL_MS) less the
// screening's (screenMsOf: zlib bytes out, whole-image bytes in), the match graphs' (graphMsOf: raw and zlib bytes) and
// the rest's (OTHER_MS) leaves parse units (UNIT_MS each). Before each image the units left are water-filled over the
// images left by their estimated need (NEED_SLACK over needOf): the cheap ones run in full, the costliest are capped
// alike, and what one leaves passes to the next. The model is fit on one fast core: a set models about 8.4 s there.
const MODEL_MS = 8400;
// Raw at most SMALL bytes: two whole and two block iterations at tree depth 512; larger, one and one at depth 256.
const SMALL = 1 << 20;
const UNIT_MS = 11e-6;
const OTHER_MS = 150;
const NEED_SLACK = 1.3;
const screenMsOf = (w: { out: number; quick: number }) => 6.4e-5 * w.out + 2.7e-5 * w.quick;
const graphMsOf = (n: number, z: number) => 1.56e-4 * n + 3.3e-4 * z;
const needOf = (n: number, z: number) => NEED_SLACK * Math.max(10 * n, 7.4 * n + 71 * Math.sqrt(n * z) - 24 * z);

function waterCap(needs: number[], units: number) {
  const sorted = needs.slice().sort((x, y) => x - y);
  let left = units;
  for (let i = 0; i < sorted.length; i++) {
    const cap = left / (sorted.length - i);
    if (sorted[i] >= cap) return cap;
    left -= sorted[i];
  }
  return Infinity;
}

async function main() {
  const { decodePng, allFiltered, assemble, encodePng } = await import('./src/png.mjs');
  const { formsOf, chunkBytes } = await import('./src/color.mjs');
  const { chooseFilters, brute, screenWork } = await import('./src/filters.mjs');
  const zlibBytes = (raw) => {
    const z = deflateSync(raw, { level: 6, memLevel: 9 }).length;
    screenWork.quick += raw.length;
    screenWork.out += z; screenWork.calls++;
    return z;
  };
  const { deflateOptimal } = await import('./src/deflate.mjs');

  function screen(png) {
    const { width, height, rgba } = decodePng(png);
    let forms = formsOf(rgba, width, height).filter((form) => form.colourType !== 3 || PALETTE_ORDERS.has(form.label));
    if (forms.some((form) => form.colourType === 0)) forms = forms.filter((form) => form.colourType !== 3);
    const candidates = [];
    const add = (form, all, stride, types) => {
      const c = { form, all, stride, types };
      c.weight = zlibBytes(assemble(all, types, height, stride)) + chunkBytes(form);
      candidates.push(c);
      return c;
    };
    const edgeOf = (plain) => {
      const bytes = height * (plain.stride + 1);
      return plain.weight * 4 >= bytes ? STRIPS_NOISE : plain.weight * 10 >= bytes ? EDGE_FAST : EDGE;
    };
    const edged = (plain) => add(plain.form, plain.all, plain.stride, chooseFilters(plain.all, height, plain.stride, edgeOf(plain)));
    let palette = null;
    for (const form of forms) {
      const stride = width * form.bpp;
      const all = allFiltered(form.samples, width, height, form.bpp);
      const plain = add(form, all, stride, chooseFilters(all, height, stride, 0));
      if (form.colourType === 3) {
        const dup = add(form, all, stride, chooseFilters(all, height, stride, 'dupup'));
        const weight = Math.min(plain.weight, dup.weight);
        if (palette === null || weight < palette.weight) palette = { plain, weight };
      } else if (form.colourType === 0) {
        const forced = add(form, all, stride, brute(all, height, stride, { zero: true }));
        if (forced.weight >= GREY_EDGE * plain.weight) edged(plain);
      } else edged(plain);
    }
    if (palette !== null) edged(palette.plain);
    let best = candidates[0];
    for (const c of candidates) if (c.weight < best.weight) best = c;
    const { form, stride, weight } = best;
    return { width, height, form, stride, weight, raw: assemble(best.all, best.types, height, stride) };
  }
  const ids = readdirSync(I).sort();
  const picks = ids.map((id) => {
    const pick = screen(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
    pick.form.samples = null;
    return pick;
  });
  const graphMs = picks.reduce((sum, p) => sum + graphMsOf(p.raw.length, p.weight), 0);
  const need = picks.map((p) => needOf(p.raw.length, p.weight));
  const units = Math.max(0, MODEL_MS - OTHER_MS - screenMsOf(screenWork) - graphMs) / UNIT_MS;
  const meter = { work: 0, rate: 0, spare: 0 };
  for (let k = 0; k < ids.length; k++) {
    const { width, height, form, stride, raw } = picks[k];
    picks[k] = null;
    meter.spare = 0;
    meter.rate = waterCap(need.slice(k), Math.max(0, units - meter.work)) / raw.length;
    const small = raw.length <= SMALL;
    const idat = deflateOptimal(raw, { stride, bpp: form.bpp, iterations: small ? 2 : 1, patience: 1, blockIterations: small ? 2 : 1, blockPatience: 1, rounds: 1, depth: small ? 512 : 256, splitEffort: 0, wholeHuff: false, zlib: false, meter });
    mkdirSync(join(O, ids[k]), { recursive: true });
    writeFileSync(join(O, ids[k], 'image.png'), encodePng(width, height, form, idat));
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
