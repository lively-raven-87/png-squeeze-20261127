# png-squeeze

A small lossless PNG re-compressor for 1280×720 RGBA screenshots. It reads
each stored PNG, decodes it to raw pixels, and rewrites it in the smallest
lossless form it can find — same pixels, fewer bytes.

## Approach

1. **Decode** the input PNG (inflate + unfilter) to raw RGBA.
2. **Analyse** the pixels: all-opaque? all-grey? at most 256 distinct colours?
3. **Try the lossless forms** that can hold the image exactly:
   - palette (colour type 3) when there are ≤ 256 colours, with entries
     ordered by frequency and, separately, by luminance; transparent entries
     first so the tRNS chunk stays short;
   - grey (type 0) or grey+alpha (type 4) when every pixel is grey;
   - RGB (type 2) or RGBA (type 6) otherwise;
   - when every non-opaque pixel is one single fully-transparent colour,
     the alpha channel is dropped and keyed with tRNS instead.
4. **Filter search**: for each form, try one fixed filter for every row, the
   minimum-|signed-byte| per-row plan, the fewest-distinct-pairs per-row
   plan, and a brute-force per-row plan that weighs each row's five filters
   by actually deflating the row against the 32 KiB written before it.
5. **Screen** every plan with zlib level 6 (counting PLTE/tRNS overhead),
   keep the smallest, then re-compress the winner at level 9 with two
   strategies, and try an optimal-parsing DEFLATE compressor on the
   winner's data as well, keeping whichever stream is smaller (the optimal
   stream is only used when it inflates back to exactly the same bytes).

## The optimal-parsing compressor

Besides zlib level 9, the entry ships its own DEFLATE compressor, written
from the DEFLATE format (RFC 1951). For each position it finds, per match
length, the smallest distance achieving it (hash chains), then picks the
cheapest sequence of literals and matches with dynamic programming under a
Huffman cost model, and writes the sequence with dynamic Huffman codes
(lengths limited to 15 bits, Kraft sum repaired exactly). It usually beats
zlib level 9 by a few percent on screenshot data; when it does not, the
zlib stream is kept instead.

## Properties

- Lossless: every pixel's red, green, blue and alpha decode exactly,
  including fully transparent pixels' colours.
- Deterministic: fixed iteration order and tie-breaks, no clock, no
  randomness — two runs on the same set produce byte-identical outputs.
- Self-contained: Node 22 built-ins only, no dependencies, no network.

## Run

```
node main.ts            # reads /input/<id>/image.png, writes /output/<id>/image.png
```

`MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` override the paths (used for
local grading on the practice set).
