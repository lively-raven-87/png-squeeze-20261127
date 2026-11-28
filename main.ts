// png-squeeze: a small lossless PNG re-compressor.
//
// Reads each 1280x720 RGBA screenshot from /input/<id>/image.png and writes a
// smaller, pixel-exact PNG to /output/<id>/image.png. The approach, in order:
//
//   1. Decode the stored PNG (inflate + unfilter) to raw RGBA.
//   2. Analyse the pixels: all-opaque? all-grey? how many distinct colours?
//   3. Try the lossless forms that can hold the image exactly:
//        - palette (colour type 3) when there are at most 256 colours,
//          entries ordered by frequency and, separately, by luminance,
//          transparent entries first so the tRNS chunk stays short;
//        - grey (type 0) or grey+alpha (type 4) when every pixel is grey;
//        - RGB (type 2) or RGBA (type 6) otherwise;
//        - when every non-opaque pixel is one single fully-transparent
//          colour, drop the alpha channel and key it with tRNS instead.
//   4. For each form, try several per-row filter plans: one fixed filter for
//      every row, the minimum-|signed-byte| plan, the fewest-distinct-pairs
//      plan, and a brute-force plan that weighs each row's five filters by
//      actually deflating the row against the 32 KiB written before it.
//   5. Screen every plan with zlib level 6, keep the smallest (counting the
//      PLTE/tRNS chunk overhead), then re-compress the winner at level 9
//      with two strategies, and try an optimal-parsing DEFLATE compressor
//      on the winner's data as well, keeping whichever stream is smaller
//      (the optimal stream is only used when it inflates back exactly).
//
// Everything is deterministic: fixed iteration order, fixed tie-breaks, no
// clock, no randomness, no network, no files outside /input and /output.

import { deflateSync, inflateSync, constants as zconst } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------- CRC32 ---

// Standard CRC-32 (polynomial 0xEDB88320), built once at startup.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ------------------------------------------------------------ PNG decode ---

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf: Uint8Array): Decoded {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) throw new Error('not a PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 0;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  while (pos + 8 <= buf.length) {
    const len = view.getUint32(pos);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(pos + 8);
      height = view.getUint32(pos + 12);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG (need 8-bit, non-interlaced)');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (channels === undefined) throw new Error('unsupported colour type ' + colourType);
  const packed = new Uint8Array(idatLen);
  let at = 0;
  for (const chunk of idat) {
    packed.set(chunk, at);
    at += chunk.length;
  }
  const raw = inflateSync(packed);
  const stride = width * channels;
  const samples = new Uint8Array(width * height * channels);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const row = raw.subarray(src, src + stride);
    src += stride;
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const dst = samples.subarray(y * stride, (y + 1) * stride);
    const bpp = channels;
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? dst[i - bpp] : 0;
      const up = prev !== null ? prev[i] : 0;
      const upLeft = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      let v = row[i];
      if (filter === 1) v = (v + left) & 0xff;
      else if (filter === 2) v = (v + up) & 0xff;
      else if (filter === 3) v = (v + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paethPredictor(left, up, upLeft)) & 0xff;
      dst[i] = v;
    }
  }
  // Expand the samples to RGBA.
  const out = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    out.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, d = 0, s = 0; i < width * height; i++, d += 4, s += 3) {
      out[d] = samples[s];
      out[d + 1] = samples[s + 1];
      out[d + 2] = samples[s + 2];
      out[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const g = samples[i];
      out[d] = g;
      out[d + 1] = g;
      out[d + 2] = g;
      out[d + 3] = 255;
    }
  } else {
    throw new Error('input colour type ' + colourType + ' not handled');
  }
  return { width, height, rgba: out };
}

// ------------------------------------------------------------ PNG encode ---

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8; // bit depth
  data[9] = colourType;
  data[10] = 0; // compression
  data[11] = 0; // filter
  data[12] = 0; // interlace
  return chunk('IHDR', data);
}

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

function encodePng(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const signature = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const parts: Uint8Array[] = [signature, ihdr(width, height, form.colourType)];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ------------------------------------------------------------- image scan ---

interface Colour {
  word: number;
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else counts.set(word, k + 1);
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [];
    for (const [word, count] of counts) {
      colours.push({
        word,
        r: (word >>> 24) & 0xff,
        g: (word >>> 16) & 0xff,
        b: (word >>> 8) & 0xff,
        a: word & 0xff,
        count,
      });
    }
  }
  return { opaque, grey, colours };
}

// One fully-transparent colour value that every non-opaque pixel shares and
// no opaque pixel uses, so the alpha channel can be replaced by a tRNS key.
// Returns the value (grey byte, or 0xRRGGBB) or null.
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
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

function samplesOf(rgba: Uint8Array, colourType: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colourType === 0) out[s] = rgba[d];
    else if (colourType === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// Palette entries: transparent ones first (by alpha), then by `order`
// ('count' = most frequent first, 'luminance' = darkest first). Ties break
// by the colour word so the order is fully deterministic.
function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): Form {
  const lum = (c: Colour) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(word)!;
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba: Uint8Array, info: Analysis): { form: Form; filters: (number | string)[] }[] {
  const out: { form: Form; filters: (number | string)[] }[] = [];
  if (info.colours !== null) {
    for (const order of ['count', 'luminance']) {
      out.push({
        form: paletteForm(rgba, info.colours, order),
        filters: order === 'count' ? [0] : [0, 'minsum', 'brute'],
      });
    }
    if (!info.grey) return out;
  }
  const key = info.opaque ? null : transparentKey(rgba, info.grey);
  let colourType: number;
  let trns: Uint8Array | null = null;
  if (info.grey) {
    colourType = info.opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = info.opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType]!;
  out.push({
    form: { colourType, bpp, samples: samplesOf(rgba, colourType), plte: null, trns },
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return out;
}

// --------------------------------------------------------------- filtering ---

function filterInto(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev !== null ? prev[i] : 0;
    const upLeft = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    let v = cur[i];
    if (type === 1) v -= left;
    else if (type === 2) v -= up;
    else if (type === 3) v -= (left + up) >> 1;
    else v -= paethPredictor(left, up, upLeft);
    out[i] = v;
  }
}

// Sum of |signed byte| over a filtered row: the classic PNG filter heuristic.
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct neighbouring byte pairs a filtered row holds.
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;

// Filter `samples` (height rows of width*bpp) by `choice` into `raw`:
// a fixed filter number, or 'minsum' / 'pairs' / 'brute' per-row plans.
// 'brute' weighs each row's five filters by deflating the row against the
// 32 KiB written before it, at level 4. Ties keep the lowest filter type.
function applyFilters(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: number | string,
  raw: Uint8Array,
): Uint8Array {
  const stride = width * bpp;
  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterInto(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      trials[t][0] = t;
      filterInto(t, cur, prev, bpp, trials[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trials[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trials[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trials[t], {
          level: 4,
          memLevel: 9,
          dictionary: before.length === 0 ? undefined : before,
        }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trials[type], at);
  }
  return raw;
}

// ------------------------------------------- optimal-parsing deflate ---
//
// A small optimal-parsing DEFLATE compressor (in the manner of zopfli),
// written from the DEFLATE format (RFC 1951). It beats zlib level 9 by
// choosing the LZ77 parse with dynamic programming instead of greedy lazy
// matching: for each position it finds, per match length, the smallest
// distance achieving it (hash chains), then picks the cheapest sequence of
// literals and matches under a Huffman cost model, and finally writes the
// sequence with dynamic Huffman codes. Two cost-model passes: fixed costs,
// then dynamic costs from the first parse (symbols unused in the first
// parse are priced at their fixed cost, never at zero, or the parse would
// prefer them as free literals). The stream is wrapped as zlib and is
// always checked by inflating it back before use; on any mismatch the
// caller keeps zlib's stream instead.

const OPT_LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const OPT_LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const OPT_DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const OPT_DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function optLengthCode(len: number): number {
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (OPT_LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function optDistCode(dist: number): number {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (OPT_DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

const OPT_FIXED_LIT = new Uint8Array(288);
for (let i = 0; i < 288; i++) OPT_FIXED_LIT[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const OPT_FIXED_DIST = new Uint8Array(30).fill(5);

class OptBitWriter {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  write(value: number, n: number): void {
    this.acc |= value << this.nbits;
    this.nbits += n;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  finish(): Uint8Array {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
    return new Uint8Array(this.bytes);
  }
}

function optReverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

function optBuildCodes(lengths: Uint8Array): { codes: Uint32Array; lengths: Uint8Array } {
  const n = lengths.length;
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Uint16Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const codes = new Uint32Array(n);
  let code = 0;
  const next = new Uint32Array(maxLen + 1);
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    next[b] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len === 0) continue;
    codes[i] = optReverseBits(next[len]++, len);
  }
  return { codes, lengths };
}

// Huffman code lengths from frequencies, limited to maxBits. Tree build,
// cap at maxBits, then repair the Kraft sum to exactly 1 with the exact
// unit operation: move one leaf from the deepest level below maxBits down
// one level (two leaves there) and drop one leaf at maxBits; each step cuts
// the Kraft sum by exactly 2^-maxBits, so it lands on 1. Lengths are then
// reassigned by frequency (shortest to the most frequent).
function optHuffmanLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  interface OptNode {
    f: number;
    sym: number;
    left: OptNode | null;
    right: OptNode | null;
  }
  const heap: OptNode[] = syms.map((s) => ({ f: freq[s], sym: s, left: null, right: null }));
  heap.sort((a, b) => a.f - b.f);
  const insert = (nd: OptNode): void => {
    let i = 0;
    while (i < heap.length && heap[i].f < nd.f) i++;
    heap.splice(i, 0, nd);
  };
  while (heap.length > 1) {
    const a = heap.shift()!;
    const b = heap.shift()!;
    insert({ f: a.f + b.f, sym: -1, left: a, right: b });
  }
  const walk = (nd: OptNode, d: number): void => {
    if (nd.sym >= 0) {
      lengths[nd.sym] = d;
      return;
    }
    walk(nd.left!, d + 1);
    walk(nd.right!, d + 1);
  };
  walk(heap[0], 0);
  const blCount = new Uint16Array(maxBits + 1);
  let kraft = 0;
  for (const s of syms) {
    if (lengths[s] > maxBits) lengths[s] = maxBits;
    blCount[lengths[s]]++;
    kraft += 1 << (maxBits - lengths[s]);
  }
  const target = 1 << maxBits;
  while (kraft > target) {
    let m = maxBits - 1;
    while (m > 0 && blCount[m] === 0) m--;
    if (m === 0 || blCount[maxBits] === 0) break; // cannot happen for a capped tree
    blCount[m]--;
    blCount[m + 1] += 2;
    blCount[maxBits]--;
    kraft -= 1;
  }
  syms.sort((a, b) => freq[b] - freq[a] || a - b);
  let k = 0;
  for (let len = 1; len <= maxBits; len++) {
    for (let j = 0; j < blCount[len] && k < syms.length; j++) lengths[syms[k++]] = len;
  }
  return lengths;
}

// RLE-encode code lengths into [symbol, extraValue, extraBits] triples.
function optRleLengths(lengths: Uint8Array): [number, number, number][] {
  const out: [number, number, number][] = [];
  const n = lengths.length;
  let i = 0;
  while (i < n) {
    const v = lengths[i];
    if (v === 0) {
      let run = 0;
      while (i + run < n && lengths[i + run] === 0) run++;
      i += run;
      while (run >= 11) {
        const take = Math.min(run, 138);
        out.push([18, take - 11, 7]);
        run -= take;
      }
      if (run >= 3) {
        out.push([17, run - 3, 3]);
        run = 0;
      }
      while (run > 0) {
        out.push([0, 0, 0]);
        run--;
      }
    } else {
      out.push([v, 0, 0]);
      i++;
      let run = 0;
      while (i + run < n && lengths[i + run] === v) run++;
      const total = run;
      while (run >= 3) {
        const take = Math.min(run, 6);
        out.push([16, take - 3, 2]);
        run -= take;
      }
      for (let k = 0; k < run; k++) out.push([v, 0, 0]);
      i += total;
    }
  }
  return out;
}

const OPT_CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface OptItem {
  lit: number;
  len: number;
  dist: number;
}

function optEmitBlock(bw: OptBitWriter, seq: OptItem[], litLengths: Uint8Array, distLengths: Uint8Array, isFinal: boolean): void {
  const { codes: litCodes } = optBuildCodes(litLengths);
  const { codes: distCodes } = optBuildCodes(distLengths);
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLengths.subarray(0, hlit), 0);
  all.set(distLengths.subarray(0, hdist), hlit);
  const rle = optRleLengths(all);
  const clFreq = new Uint32Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLengths = optHuffmanLengths(clFreq, 7);
  // A code-length code needs at least two nonzero lengths to be valid.
  let nz = 0;
  for (let i = 0; i < 19; i++) if (clLengths[i] > 0) nz++;
  if (nz < 2) {
    for (let i = 0; i < 19; i++) {
      if (clLengths[i] === 0 && clFreq[i] === 0) {
        clLengths[i] = 1;
        nz++;
        break;
      }
    }
    if (nz < 2) clLengths[clFreq[0] > 0 ? 1 : 0] = 1;
  }
  let hclen = 19;
  while (hclen > 4 && clLengths[OPT_CL_ORDER[hclen - 1]] === 0) hclen--;
  const { codes: clCodes } = optBuildCodes(clLengths);
  bw.write(isFinal ? 1 : 0, 1);
  bw.write(2, 2);
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.write(clLengths[OPT_CL_ORDER[i]], 3);
  for (const [s, ev, eb] of rle) {
    bw.write(clCodes[s], clLengths[s]);
    if (eb > 0) bw.write(ev, eb);
  }
  for (const item of seq) {
    if (item.len === 0) {
      bw.write(litCodes[item.lit], litLengths[item.lit]);
    } else {
      const lc = optLengthCode(item.len);
      const sym = 257 + lc;
      bw.write(litCodes[sym], litLengths[sym]);
      if (OPT_LEN_EXTRA[lc] > 0) bw.write(item.len - OPT_LEN_BASE[lc], OPT_LEN_EXTRA[lc]);
      const dc = optDistCode(item.dist);
      bw.write(distCodes[dc], distLengths[dc]);
      if (OPT_DIST_EXTRA[dc] > 0) bw.write(item.dist - OPT_DIST_BASE[dc], OPT_DIST_EXTRA[dc]);
    }
  }
  bw.write(litCodes[256], litLengths[256]);
}

// Match finder: hash chains over the whole stream.
class OptMatcher {
  data: Uint8Array;
  n: number;
  head: Int32Array;
  prev: Int32Array;
  constructor(data: Uint8Array) {
    this.data = data;
    this.n = data.length;
    this.head = new Int32Array(32768).fill(-1);
    this.prev = new Int32Array(data.length).fill(-1);
  }
  hash(i: number): number {
    const d = this.data;
    return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & 0x7fff;
  }
  insert(i: number): void {
    if (i + 2 >= this.n) return;
    const h = this.hash(i);
    this.prev[i] = this.head[h];
    this.head[h] = i;
  }
  // Fill `subAt` (length 30, indexed by length code): subAt[c] = smallest
  // distance achieving a match of length >= the top length of code c;
  // subAt[29] = the distance of the longest match found. Candidates are
  // walked most-recent first, i.e. smallest distance first, so the first
  // candidate reaching a length fixes its smallest distance.
  sublen(i: number, maxLen: number, chainLimit: number, subAt: Int32Array): number {
    const data = this.data;
    subAt.fill(0);
    if (i + 2 >= this.n) return 0;
    let best = 0;
    let cand = this.prev[i];
    let steps = 0;
    const limit = i > 32768 ? i - 32768 : 0;
    while (cand >= limit && steps < chainLimit) {
      steps++;
      const maxL = Math.min(maxLen, this.n - i);
      if (best < maxL && data[cand + best] === data[i + best]) {
        let len = 0;
        while (len < maxL && data[cand + len] === data[i + len]) len++;
        if (len > best) {
          const d = i - cand;
          for (let c = 0; c < 29; c++) {
            const top = OPT_CODE_TOP[c];
            if (top > best && top <= len && subAt[c] === 0) subAt[c] = d;
          }
          subAt[29] = d;
          best = len;
          if (len >= maxL) break;
        }
      }
      cand = this.prev[cand];
    }
    return best;
  }
}

// Top length of each length code (the longest length that code covers).
const OPT_CODE_TOP = OPT_LEN_BASE.map((b, c) => b + (1 << OPT_LEN_EXTRA[c]) - 1);

// Candidate lengths for a longest match of `ml`: length 3, each length
// code's top length below ml, and ml itself. Within one length code every
// length costs the same bits, so the longest in the code is always best.
const OPT_CANDS: number[][] = (() => {
  const table: number[][] = [];
  for (let ml = 0; ml <= 258; ml++) {
    const list: number[] = [];
    if (ml >= 3) {
      list.push(3);
      for (let c = 0; c < 29; c++) {
        const top = OPT_CODE_TOP[c];
        if (top > 3 && top < ml) list.push(top);
      }
      if (ml !== 3) list.push(ml);
    }
    table.push(list);
  }
  return table;
})();

// Optimal parse of [start, end) with the given per-symbol bit costs.
// Match finding happens on the fly (positions are inserted in order).
function optParseRange(
  data: Uint8Array,
  matcher: OptMatcher,
  start: number,
  end: number,
  litCost: Uint8Array,
  distCost: Uint8Array,
  chainLimit: number,
): OptItem[] {
  const n = end - start;
  const costs = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  costs[0] = 0;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const lc = optLengthCode(l);
    lenCost[l] = litCost[257 + lc] + OPT_LEN_EXTRA[lc];
  }
  const subAt = new Int32Array(30);
  for (let p = 0; p < n; p++) {
    const i = start + p;
    matcher.insert(i);
    const c = costs[p];
    if (!isFinite(c)) continue;
    const lit = c + litCost[data[i]];
    if (lit < costs[p + 1]) {
      costs[p + 1] = lit;
      choiceLen[p + 1] = 0;
    }
    if (p + 2 >= n) continue;
    const ml = matcher.sublen(i, Math.min(258, n - p), chainLimit, subAt);
    if (ml < 3) continue;
    const cands = OPT_CANDS[ml];
    for (let k = 0; k < cands.length; k++) {
      const l = cands[k];
      const d = l === ml ? subAt[29] : subAt[optLengthCode(l)];
      const dc = optDistCode(d);
      const nc = c + lenCost[l] + distCost[dc] + OPT_DIST_EXTRA[dc];
      if (nc < costs[p + l]) {
        costs[p + l] = nc;
        choiceLen[p + l] = l;
        choiceDist[p + l] = d;
      }
    }
  }
  const seq: OptItem[] = [];
  let p = n;
  while (p > 0) {
    const l = choiceLen[p];
    if (l === 0) {
      seq.push({ lit: data[start + p - 1], len: 0, dist: 0 });
      p--;
    } else {
      seq.push({ lit: 0, len: l, dist: choiceDist[p] });
      p -= l;
    }
  }
  seq.reverse();
  return seq;
}

function optAdler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function optSeqFrequencies(seq: OptItem[]): { litFreq: Uint32Array; distFreq: Uint32Array } {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (const it of seq) {
    if (it.len === 0) litFreq[it.lit]++;
    else {
      litFreq[257 + optLengthCode(it.len)]++;
      distFreq[optDistCode(it.dist)]++;
    }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

const OPT_CHAIN = 64;
const OPT_BLOCK = 524288;
const OPT_PASSES = 1;

// Optimal-parsing zlib stream of `data`, or null when it cannot be built.
// One matcher per pass, shared across blocks so matches can reach into
// earlier blocks. The caller checks the stream by inflating it back.
function optDeflate(data: Uint8Array): Uint8Array | null {
  const bw = new OptBitWriter();
  const n = data.length;
  const matchers: (OptMatcher | undefined)[] = [new OptMatcher(data)];
  for (let start = 0; start < n; start += OPT_BLOCK) {
    const end = Math.min(n, start + OPT_BLOCK);
    const isFinal = end === n;
    let seq: OptItem[] | null = null;
    let litCost: Uint8Array = OPT_FIXED_LIT;
    let distCost: Uint8Array = OPT_FIXED_DIST;
    for (let pass = 0; pass < OPT_PASSES; pass++) {
      if (!matchers[pass]) matchers[pass] = new OptMatcher(data);
      seq = optParseRange(data, matchers[pass]!, start, end, litCost, distCost, OPT_CHAIN);
      if (pass + 1 < OPT_PASSES) {
        const f1 = optSeqFrequencies(seq);
        const litLengths1 = optHuffmanLengths(f1.litFreq, 15);
        const distLengths1 = optHuffmanLengths(f1.distFreq, 15);
        if (litLengths1[256] === 0) litLengths1[256] = 1;
        if (distLengths1.every((x) => x === 0)) distLengths1[0] = 1;
        litCost = new Uint8Array(288);
        for (let i = 0; i < 288; i++) litCost[i] = litLengths1[i] > 0 ? litLengths1[i] : OPT_FIXED_LIT[i];
        distCost = new Uint8Array(30);
        for (let i = 0; i < 30; i++) distCost[i] = distLengths1[i] > 0 ? distLengths1[i] : OPT_FIXED_DIST[i];
      }
    }
    const f2 = optSeqFrequencies(seq!);
    const litLengths = optHuffmanLengths(f2.litFreq, 15);
    const distLengths = optHuffmanLengths(f2.distFreq, 15);
    if (litLengths[256] === 0) litLengths[256] = 1;
    if (distLengths.every((x) => x === 0)) distLengths[0] = 1;
    optEmitBlock(bw, seq!, litLengths, distLengths, isFinal);
  }
  const bits = bw.finish();
  const out = new Uint8Array(2 + bits.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(bits, 2);
  const ad = optAdler32(data);
  out[2 + bits.length] = (ad >>> 24) & 0xff;
  out[3 + bits.length] = (ad >>> 16) & 0xff;
  out[4 + bits.length] = (ad >>> 8) & 0xff;
  out[5 + bits.length] = ad & 0xff;
  return out;
}

// -------------------------------------------------------------- compress ---

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: zconst.Z_DEFAULT_STRATEGY };

function chunkOverhead(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function squeeze(rgba: Uint8Array): Uint8Array {
  const info = analyse(rgba);
  const candidates = formsOf(rgba, info);
  // Each form's best plan by the level-6 screen. The screen's winner is not
  // always the level-9 winner (a fixed filter can beat a brute plan once the
  // compressor changes), so the final pass below weighs every form's best.
  const perForm: { form: Form; data: Uint8Array; bytes: number }[] = [];
  let spare: Uint8Array | null = null;
  for (const { form, filters } of candidates) {
    const size = HEIGHT * (WIDTH * form.bpp + 1);
    const overhead = chunkOverhead(form);
    let best: { form: Form; data: Uint8Array; bytes: number } | null = null;
    for (const choice of filters) {
      const data =
        spare !== null && spare.length === size
          ? applyFilters(form.samples, WIDTH, HEIGHT, form.bpp, choice, spare)
          : applyFilters(form.samples, WIDTH, HEIGHT, form.bpp, choice, new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN_OPTS);
      const bytes = zlib.length + overhead;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, data, bytes };
      } else {
        spare = data;
      }
    }
    perForm.push(best!);
  }
  // Final pass: every form's best filtered data, compressed at level 9 with
  // two strategies; keep whichever stream is smaller. Then try the
  // optimal-parsing compressor on the winner's data and keep it when it is
  // smaller and inflates back to exactly the same bytes.
  let winner: { form: Form; idat: Uint8Array; bytes: number } | null = null;
  let winnerEntry: { form: Form; data: Uint8Array; bytes: number } | null = null;
  for (const entry of perForm) {
    for (const strategy of [zconst.Z_DEFAULT_STRATEGY, zconst.Z_FILTERED]) {
      const stream = deflateSync(entry.data, { level: 9, memLevel: 9, strategy });
      const bytes = stream.length + chunkOverhead(entry.form);
      if (winner === null || bytes < winner.bytes) {
        winner = { form: entry.form, idat: new Uint8Array(stream.buffer, stream.byteOffset, stream.length), bytes };
        winnerEntry = entry;
      }
    }
  }
  const optimal = optDeflate(winnerEntry!.data);
  if (optimal !== null && optimal.length + chunkOverhead(winnerEntry!.form) < winner!.bytes) {
    try {
      const back = inflateSync(optimal);
      let same = back.length === winnerEntry!.data.length;
      if (same) {
        for (let i = 0; i < back.length; i++) {
          if (back[i] !== winnerEntry!.data[i]) {
            same = false;
            break;
          }
        }
      }
      if (same) {
        winner = { form: winnerEntry!.form, idat: optimal, bytes: optimal.length + chunkOverhead(winnerEntry!.form) };
      }
    } catch {
      // Invalid optimal stream: keep zlib's.
    }
  }
  return encodePng(WIDTH, HEIGHT, winner!.form, winner!.idat);
}

// ------------------------------------------------------------------ main ---

for (const id of readdirSync(INPUT_DIR).sort()) {
  const decoded = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  if (decoded.width !== WIDTH || decoded.height !== HEIGHT) throw new Error(id + ' is not 1280x720');
  const png = squeeze(decoded.rgba);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
