// Squeezes each screenshot (/input/<id>/image.png) into the smallest PNG found (/output/<id>/image.png): every lossless
// form of the image (palette orders, grey, RGB, alpha) screened with fixed, duplicate-row, brute-force and edge filters
// by zlib, the best written by the optimal-parsing deflate under a work-count budget. Deterministic: no clock, no randomness.
// No static import: it runs alike as CommonJS (a package.json above it saying so) or as an ES module.
const { mkdirSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { deflateSync } = require('node:zlib');

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const PALETTE_STRATEGIES = [0, 'dupup', 'edge'];
const CHANNEL_STRATEGIES = [0, 'edge'];
const GREY_STRATEGIES = [0, 'brute', 'edge'];
const PALETTE_ORDERS = new Set(['plte-count', 'plte-luminance', 'plte-tsp', 'plte-seen']);
// A form whose unfiltered zlib size passes a tenth of its filtered bytes (noisy wallpaper, photos) gets the cheaper edge,
// its strips weighed by zlib -6.
const EDGE_FAST = { refine: { rows: 24, level: 6, extra: ['pairs'] }, rows: 4, ahead: 8, level: 6, passes: 1, near: 8 };
// Deflate effort, budgeted by deterministic work counts (never the clock): the set's modeled time (MODEL_MS) less the
// screening's (modeled from its zlib calls and bytes) and the rest's leaves parse units (UNIT_MS each, match graphs included).
// Before each image the units left are water-filled over the images left by their estimated need (NEED_SLACK over
// needOf): the cheap ones run in full, the costliest are capped alike, and what one leaves passes to the next.
const MODEL_MS = 30000;
const UNIT_MS = 14e-6;
const OTHER_MS = 600;
const NEED_SLACK = 1.3;
const needOf = (n: number, z: number) => NEED_SLACK * Math.max(10 * n, 785 * Math.sqrt(n * z) - 20.5 * n - 571 * z);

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
  const { chooseFilters, screenWork } = await import('./src/filters.mjs');
  const zlibBytes = (raw) => {
    const z = deflateSync(raw, { level: 9, memLevel: 9 }).length;
    screenWork.full += raw.length; screenWork.out += z; screenWork.calls++;
    return z;
  };
  const { deflateOptimal } = await import('./src/deflate.mjs');

  function screen(png) {
    const { width, height, rgba } = decodePng(png);
    let forms = formsOf(rgba, width, height).filter((form) => form.colourType !== 3 || PALETTE_ORDERS.has(form.label));
    if (forms.some((form) => form.colourType === 0)) forms = forms.filter((form) => form.colourType !== 3);
    let best = null;
    for (const form of forms) {
      let plain = 0;
      const stride = width * form.bpp;
      const all = allFiltered(form.samples, width, height, form.bpp);
      for (const strategy of form.colourType === 3 ? PALETTE_STRATEGIES : form.colourType === 0 ? GREY_STRATEGIES : CHANNEL_STRATEGIES) {
        const types = chooseFilters(all, height, stride, strategy === 'edge' && plain * 10 >= height * (stride + 1) ? EDGE_FAST : strategy);
        const weight = zlibBytes(assemble(all, types, height, stride)) + chunkBytes(form);
        if (strategy === 0) plain = weight;
        if (best === null || weight < best.weight) best = { form, all, stride, types, weight };
      }
    }
    const { form, stride, weight } = best;
    return { width, height, form, stride, weight, raw: assemble(best.all, best.types, height, stride) };
  }
  const ids = readdirSync(I).sort();
  const picks = ids.map((id) => {
    const pick = screen(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
    pick.form.samples = null;
    return pick;
  });
  const screenMs = 0.22e-3 * screenWork.out + 44e-6 * screenWork.full + 0.075 * screenWork.calls;
  const total = picks.reduce((sum, p) => sum + p.raw.length, 0);
  const need = picks.map((p) => needOf(p.raw.length, p.weight));
  const units = Math.max(0, MODEL_MS - OTHER_MS - screenMs) / UNIT_MS;
  const meter = { work: 0, rate: 0, spare: 0 };
  for (let k = 0; k < ids.length; k++) {
    const { width, height, form, stride, raw } = picks[k];
    picks[k] = null;
    meter.spare = 0;
    meter.rate = waterCap(need.slice(k), Math.max(0, units - meter.work)) / raw.length;
    const idat = deflateOptimal(raw, { stride, bpp: form.bpp, iterations: 20, patience: 3, blockIterations: 30, blockPatience: 4, rounds: 2, depth: raw.length <= 1 << 20 ? 512 : 128, zlib: false, meter });
    mkdirSync(join(O, ids[k]), { recursive: true });
    writeFileSync(join(O, ids[k], 'image.png'), encodePng(width, height, form, idat));
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
