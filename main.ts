// Squeezes each screenshot (/input/<id>/image.png) into the smallest PNG found (/output/<id>/image.png): every lossless
// form of the image (palette orders, grey, RGB, alpha) screened with fixed, duplicate-row, brute-force and strip filters
// by zlib, the best written by the optimal-parsing deflate. Deterministic: no clock, no randomness.
// No static import: it runs alike as CommonJS (a package.json above it saying so) or as an ES module.
const { mkdirSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { deflateSync } = require('node:zlib');

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const PALETTE_STRATEGIES = [0, 'dupup'];
const CHANNEL_STRATEGIES = [0, { rows: 24, level: 9 }];
const GREY_STRATEGIES = [0, 'brute', { rows: 24, level: 9 }];
const PALETTE_ORDERS = new Set(['plte-count', 'plte-luminance', 'plte-tsp']);
const zlibBytes = (raw) => deflateSync(raw, { level: 9, memLevel: 9 }).length;

async function main() {
  const { decodePng, allFiltered, assemble, encodePng } = await import('./src/png.mjs');
  const { formsOf, chunkBytes } = await import('./src/color.mjs');
  const { chooseFilters } = await import('./src/filters.mjs');
  const { deflateOptimal } = await import('./src/deflate.mjs');

  function squeeze(png) {
    const { width, height, rgba } = decodePng(png);
    let forms = formsOf(rgba, width, height).filter((form) => form.colourType !== 3 || PALETTE_ORDERS.has(form.label));
    if (forms.some((form) => form.colourType === 0)) forms = forms.filter((form) => form.colourType !== 3);
    let best = null;
    for (const form of forms) {
      const stride = width * form.bpp;
      const all = allFiltered(form.samples, width, height, form.bpp);
      for (const strategy of form.colourType === 3 ? PALETTE_STRATEGIES : form.colourType === 0 ? GREY_STRATEGIES : CHANNEL_STRATEGIES) {
        const types = chooseFilters(all, height, stride, strategy);
        const weight = zlibBytes(assemble(all, types, height, stride)) + chunkBytes(form);
        if (best === null || weight < best.weight) best = { form, all, stride, types, weight };
      }
    }
    const { form, all, stride } = best;
    const raw = assemble(all, best.types, height, stride);
    best = null;
    const small = raw.length <= 1 << 20;
    const idat = deflateOptimal(raw, { stride, bpp: form.bpp, iterations: 20, patience: 3, depth: small ? 512 : 128, zlib: false });
    return encodePng(width, height, form, idat);
  }
  for (const id of readdirSync(I).sort()) {
    const png = new Uint8Array(readFileSync(join(I, id, 'image.png')));
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), squeeze(png));
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});