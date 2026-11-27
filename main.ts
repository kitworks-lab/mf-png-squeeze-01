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
// Palette forms are weighed by zlib -9 (small images, close calls); the rest by zlib -6, those within CLOSE of the
// lightest weighed again by zlib -9. Only the palette order lightest without filters tries the edge filters.
const QUICK = 6, CLOSE = 1.05;
// A form whose unfiltered zlib size passes a tenth of its filtered bytes (noisy wallpaper, photos) gets the cheaper edge:
// strips weighed by zlib -6, refined by zlib -4. Grey noisy forms take brute force and skip edge (brute always wins).
const EDGE_FAST = { refine: { rows: 24, level: 6, context: 32768, extra: ['pairs'] }, rows: 4, ahead: 8, level: 4, context: 32768, passes: 1, near: 8 };
// Deflate effort, budgeted by deterministic work counts (never the clock). The set's modeled time (MODEL_MS) less the
// screening's (modeled from its zlib work per level) and the rest's leaves work units (UNIT_MS each; match graphs are
// charged by their own counts, estimated GRAPH_EST units a byte ahead). Before each image the units left are shared
// over the images left in proportion to their need (needOf: a constant, raw bytes and screened weight); what one
// image leaves passes to the next.
const MODEL_MS = 10800;
const UNIT_MS = 13e-6;
const OTHER_MS = 500;
const GRAPH_EST = 19;
const needOf = (n: number, z: number) => 6e6 + 5.5 * n + 350 * z;
const screenMsOf = (w) => {
  const at = (level, k) => (w[level] ?? [0, 0, 0, 0])[k];
  return 2.16e-6 * (at(4, 1) + at(4, 2)) + 4.95e-6 * at(6, 1) + 5.2e-5 * at(6, 3) + 2.35e-6 * at(8, 1) + 7.8e-5 * at(8, 2)
    + 1.13e-3 * at('F9', 3) + 2.5e-4 * at('F6', 3);
};

async function main() {
  const { decodePng, allFiltered, assemble, encodePng } = await import('./src/png.mjs');
  const { formsOf, chunkBytes } = await import('./src/color.mjs');
  const { chooseFilters, screenWork, zcount } = await import('./src/filters.mjs');
  const zlibBytes = (raw, level = 9) => {
    const z = deflateSync(raw, { level, memLevel: 9 }).length;
    zcount('F' + level, raw.length, 0, z);
    return z;
  };
  const { deflateOptimal } = await import('./src/deflate.mjs');

  function screen(png) {
    const { width, height, rgba } = decodePng(png);
    let forms = formsOf(rgba, width, height).filter((form) => form.colourType !== 3 || PALETTE_ORDERS.has(form.label));
    if (forms.some((form) => form.colourType === 0)) forms = forms.filter((form) => form.colourType !== 3);
    const tried = [], seen = [];
    const weigh = (form, all, stride, strategy) => {
      const types = chooseFilters(all, height, stride, strategy);
      const level = form.colourType === 3 ? 9 : QUICK;
      const weight = zlibBytes(assemble(all, types, height, stride), level) + chunkBytes(form);
      seen.push({ form, all, stride, types, weight, level });
      return weight;
    };
    for (const form of forms) {
      const stride = width * form.bpp;
      const all = allFiltered(form.samples, width, height, form.bpp);
      let plain = Infinity, cheap = Infinity;
      for (const strategy of form.colourType === 3 ? PALETTE_STRATEGIES : form.colourType === 0 ? GREY_STRATEGIES : CHANNEL_STRATEGIES) {
        const noisy = plain * 10 >= height * (stride + 1);
        if (strategy === 'brute' && !noisy) continue;
        if (strategy === 'edge' && form.colourType === 0 && noisy) continue;
        if (strategy === 'edge' && form.colourType === 3) { tried.push({ form, all, stride, cheap }); continue; }
        const weight = weigh(form, all, stride, strategy === 'edge' && noisy ? EDGE_FAST : strategy);
        if (strategy === 0) plain = weight;
        cheap = Math.min(cheap, weight);
      }
    }
    tried.sort((x, y) => x.cheap - y.cheap);
    if (tried.length > 0) weigh(tried[0].form, tried[0].all, tried[0].stride, 'edge');
    const low = Math.min(...seen.map((c) => c.weight));
    const close = seen.filter((c) => c.weight <= low * CLOSE);
    for (const c of close) if (close.length > 1 && c.level !== 9) c.weight = zlibBytes(assemble(c.all, c.types, height, c.stride)) + chunkBytes(c.form);
    const best = close.reduce((x, y) => (y.weight < x.weight ? y : x));
    const { form, stride, weight } = best;
    return { width, height, form, stride, weight, raw: assemble(best.all, best.types, height, stride) };
  }

  const ids = readdirSync(I).sort();
  const picks = ids.map((id) => {
    const pick = screen(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
    pick.form.samples = null;
    return pick;
  });
  const need = picks.map((p) => needOf(p.raw.length, p.weight));
  const graphEst = picks.map((p) => GRAPH_EST * p.raw.length);
  const units = Math.max(0, MODEL_MS - OTHER_MS - screenMsOf(screenWork)) / UNIT_MS;
  const meter = { work: 0, rate: 0, spare: 0 };
  for (let k = 0; k < ids.length; k++) {
    const { width, height, form, stride, raw } = picks[k];
    picks[k] = null;
    let pool = units - meter.work, want = 0;
    for (let j = k; j < ids.length; j++) { pool -= graphEst[j]; want += need[j]; }
    meter.spare = 0;
    meter.rate = pool >= want ? Infinity : (need[k] * Math.max(0, pool)) / want / raw.length;
    const idat = deflateOptimal(raw, { stride, bpp: form.bpp, iterations: 1, patience: 1, blockIterations: 12, blockPatience: 1, rounds: 1, depth: raw.length <= 1 << 20 ? 512 : 128, zlib: false, meter });
    mkdirSync(join(O, ids[k]), { recursive: true });
    writeFileSync(join(O, ids[k], 'image.png'), encodePng(width, height, form, idat));
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
