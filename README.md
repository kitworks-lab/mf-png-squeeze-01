# PNG Squeeze — Optimal Lossless Screenshot Compressor

Built for [make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127) ("Squeeze screenshots into the smallest PNG, 27 November 2026").

## Run locally

```bash
MAKEFUN_INPUT_DIR=/path/to/input MAKEFUN_OUTPUT_DIR=/path/to/output node main.ts
```

Pure Node 22, no dependencies. Output is deterministic: no clock, randomness or environment (beyond the two
directories) affects any choice, so two runs write identical bytes.

## How it works

1. **Forms** (`src/color.mjs`): every lossless way to write the image — palette (count, luminance, TSP and
   first-seen orders, with tRNS), grey, grey+alpha, RGB, RGBA. Palette is dropped when a grey form exists.
2. **Filter screening** (`src/filters.mjs`, `main.ts`): each form tries fixed None, `dupup` (Up on repeated rows, palette),
   `brute` (per-row zlib -4 with 32 KiB context, grey; a row some filter makes all zero takes it without trials) and
   `edge`: 24-row strips by zlib -8 choosing among None/Sub/Up/Paeth and per-row `pairs` (identical candidates weighed
   once), then 4-row blocks within 8 rows of a filter change refined by zlib -6 with 8 rows of lookahead. Noisy forms
   (unfiltered zlib size >= 10% of raw) use strips by zlib -6 refined by zlib -4; mostly-noise forms (>= 25%) strips by
   zlib -4 alone. `edge` runs on the best palette order only, and on grey only when brute force barely beats None.
   Every candidate is weighed by whole-image zlib -6; the lightest wins.
3. **Match graph** (`src/match.mjs`): binary-tree (BT3) finder plus PNG-shaped probes (row above, pixel left,
   multiples of the stride) keep every position's Pareto-optimal (length, distance) edges; 4-byte word compares, whole
   equal-byte and pixel-period run skips, probe lengths carried over from the previous position, distance symbols cached
   per edge.
4. **Optimal parsing** (`src/deflate.mjs`): shortest path over the graph. For RGB(A) the first parse is priced by the
   bytes' own histogram entropy, which halves the iterations needed; then entropy-model refinement iterations. The edge
   cost takes the cheapest distance among edges at least as long, with skip tables for lengths that cannot improve.
5. **Block splitting**: each 1 MiB segment is split (nine-probe narrowing search over fast block-size estimates) into up
   to 15 blocks; each block is re-optimized and finally priced by exact Huffman lengths. Images up to 1 MiB of raw take
   two whole and two block iterations at tree depth 512, larger ones one and one at depth 256.
6. **Block coding** (`src/huffman.mjs`): two-queue Huffman (package-merge only when a code passes 15 bits),
   RLE-optimized code-length encoding, stored/fixed/dynamic chosen per block by exact size.

### Deterministic time budget

No clock is read. Screening counts its zlib work (bytes in and out); deflate counts parsed positions, edges and tokens.
`main.ts` models the screening and match-graph time from those counts, leaves the rest of an ~8.4 s modeled budget
(one fast core) to parsing, and before each image water-fills the work left over the images left by their estimated
need: cheap images run in full, the costliest are capped alike, and what one leaves passes to the next. Practice and
typical generated sets finish in 5–8.5 s locally, mostly-noise worst cases in ~10 s, so a container 4x slower stays
inside the 60 s wall budget.

## Benchmarks (local desktop, one process, serial; previous commit in brackets)

| Set | Score | Time | Peak RSS |
|---|---:|---:|---:|
| practice | 800,018 (800,092) | 7.0 – 7.2 s (8.0 – 8.2 s) | 257 MB |
| 12 generated sets (seeded) | 784,970 – 811,797 | 4.9 – 8.4 s | 200 – 251 MB |
| heaviest generated s6 | 790,198 (787,691) | 8.4 s (9.7 s) | 222 MB |
| worst case: 8 noisiest images of all sets | 744,572 (742,745) | 9.8 s (12.7 s) | 198 MB |
Practice outputs are byte-identical across runs; every output decodes to the exact RGBA of its input.
