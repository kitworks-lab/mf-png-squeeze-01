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
   `brute` (per-row zlib with 32 KiB context, grey only) and `edge`: zlib-weighed 24-row strips choosing among the five
   filters and per-row `pairs`, then 4-row blocks within 8 rows of a filter change refined with 8 rows of lookahead.
   Noisy forms (unfiltered zlib size >= 10% of raw) use a zlib -6 variant of `edge` at about half the cost. The form and
   filters with the smallest zlib -9 stream win.
3. **Match graph** (`src/match.mjs`): binary-tree (BT3) finder plus PNG-shaped probes (row above, pixel left,
   multiples of the stride) keep every position's Pareto-optimal (length, distance) edges; 4-byte word compares.
4. **Optimal parsing** (`src/deflate.mjs`): shortest path over the graph under an iterated cost model (Zopfli-style
   entropy smoothing with randomized restarts, patience-limited), the edge cost taking the cheapest distance among
   edges at least as long, with skip tables for lengths that cannot improve. A final pass prices with exact Huffman
   lengths.
5. **Block splitting**: each 1 MiB segment is split (nine-probe narrowing search, one token pass per probe round) into
   up to 15 blocks, each re-optimized; a second round re-splits from the refined tokens while it saves bits.
6. **Block coding** (`src/huffman.mjs`): length-limited package-merge Huffman, RLE-optimized code-length encoding,
   stored/fixed/dynamic chosen per block by exact size.

### Deterministic time budget

Screening counts its zlib calls and bytes; deflate counts parsed positions, edges and tokens. `main.ts` models the
set's time from these counts (no clock), gives the deflate stage what is left of a ~30 s budget, and water-fills it
over the images by estimated need: light images run to convergence, the heaviest are capped alike, and unused work
passes to the next image. Typical sets run uncapped; noisy-wallpaper sets are trimmed to stay under ~31 s locally.

## Benchmarks (local, one process; previous commit in brackets)

| Set | Score | Time | Peak RSS |
|---|---:|---:|---:|
| practice | 800,955 (797,887) | 24 – 28 s | <= 268 MB |
| unseen generated set A | 800,549 (798,820) | 24 s | 251 MB |
| unseen generated set B | 793,134 (789,334) | 26 s | 229 MB |
| unseen generated set C | 798,240 (794,394) | 26 s | 273 MB |
| noisy-wallpaper sets (6) | 781k – 806k | 20 – 31 s | <= 266 MB |

Practice outputs are byte-identical across runs; every output decodes to the exact RGBA of its input.
