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
2. **Filter screening** (`src/filters.mjs`, `main.ts`): each form tries fixed None, `dupup` (Up on repeated rows),
   `brute` (per-row zlib -4 with 32 KiB context, noisy grey only) and `edge`: zlib-weighed 24-row strips choosing
   among the five filters and per-row `pairs`, then 4-row blocks within 8 rows of a filter change refined with 8 rows
   of lookahead. Noisy forms (unfiltered zlib size >= 10% of raw) use a cheaper `edge` (strips by zlib -6, refinement
   by zlib -4); only the best palette order tries `edge`. Two-stage weigh: palette candidates by zlib -9, others by
   zlib -6, and every candidate within 5% of the lightest is re-weighed by zlib -9 before the pick.
3. **Match graph** (`src/match.mjs`): binary-tree (BT3) finder plus PNG-shaped probes (row above, pixel left,
   multiples of the stride) keep every position's Pareto-optimal (length, distance) edges; 4-byte word compares and
   whole-run skips; distance symbols cached per edge.
4. **Optimal parsing** (`src/deflate.mjs`): shortest path over the graph. The start model is seeded from the bytes'
   own entropy and a lazy parse's match statistics; one refinement iteration with momentum (extrapolated costs)
   follows. The edge cost takes the cheapest distance among edges at least as long, with skip tables for lengths that
   cannot improve.
5. **Block splitting**: each 1 MiB segment is split (nine-probe narrowing search over fast exact block sizes) into up to
   15 blocks; each block is re-optimized (up to 12 iterations, stopping when one gains < 0.07%), then priced by exact
   Huffman lengths.
6. **Block coding** (`src/huffman.mjs`): two-queue Huffman (package-merge only when a code passes 15 bits),
   RLE-optimized code-length encoding, stored/fixed/dynamic chosen per block by exact size.

### Deterministic time budget

No clock is read. Screening counts its zlib work per level (calls, input, dictionary and output bytes); deflate counts
parsed positions, edges and tokens, and each match graph is charged by its own tree steps and edges. `main.ts` models
the screening time from its counts, leaves a ~10.8 s modeled budget for the rest, and before each image shares the work
left over the images left in proportion to their need (a constant plus raw size plus screened size); within an image the
budget is shared over its blocks by size, and what one image leaves passes to the next. Typical sets finish in 7.5–9.5 s
locally, so a container 3–4x slower stays well inside the 60 s wall budget.

## Benchmarks (local desktop, one process, serial; previous commit in brackets)

| Set | Score | Time | Peak RSS |
|---|---:|---:|---:|
| practice | 800,092 (800,955) | 8.0 – 8.2 s (28.7 s) | 207 MB |
| unseen generated set A | 803,576 | 8.9 s | 190 MB |
| unseen generated set B | 798,783 | 7.5 s | 198 MB |
| unseen generated set C | 808,471 | 8.2 s | 184 MB |
| unseen generated set F | 805,920 | 9.2 s | 208 MB |
| unseen generated set H | 790,718 | 9.3 s | 204 MB |
| noisy-wallpaper set D | 778,127 | 9.5 s | 210 MB |
| noisy-wallpaper set E | 782,814 | 8.3 s | 241 MB |

Practice outputs are byte-identical across runs; every output decodes to the exact RGBA of its input.
