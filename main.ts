// png-squeeze: lossless PNG re-compressor for 1280x720 screenshots.
//
// Reads each /input/<id>/image.png (a stored RGBA PNG), decodes it to raw
// pixels, then writes the same pixels back as the smallest PNG it can:
// colour-type reduction (palette / grey / grey+alpha / RGB / RGBA), a
// per-row filter picked by minimum sum of absolute differences, and
// zlib level 9. Pure function of the input bytes: no clock, no random
// source, so two runs write byte-identical outputs.
//
// Node 22, standard library only, no install step.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC-32 (IEEE polynomial), table built once at load. ----
const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 0);
  return Buffer.concat([head, data, tail]);
}

function paeth(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

// ---- Decode a PNG to raw RGBA (bit depth 8, any colour type). ----
interface Decoded {
  width: number;
  height: number;
  rgba: Buffer; // width * height * 4
}

function decodePng(src: Buffer): Decoded {
  if (src.length < 8 || src.readUInt32BE(0) !== 0x89504e47 || src.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error('not a PNG');
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let palette: Buffer | null = null;
  let transparency: Buffer | null = null;
  const idat: Buffer[] = [];
  let off = 8;
  while (off + 8 <= src.length) {
    const len = src.readUInt32BE(off);
    const type = src.toString('ascii', off + 4, off + 8);
    const data = src.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colourType = data[9];
    } else if (type === 'PLTE') {
      palette = Buffer.from(data);
    } else if (type === 'tRNS') {
      transparency = Buffer.from(data);
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('only bit depth 8 is supported');
  const bppIn = colourType === 6 ? 4 : colourType === 2 ? 3 : colourType === 4 ? 2 : 1;
  const rowBytes = width * bppIn;
  const raw = inflateSync(Buffer.concat(idat));
  const rgba = Buffer.alloc(width * height * 4);
  const prev = Buffer.alloc(rowBytes);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const row = raw.subarray(pos, pos + rowBytes);
    pos += rowBytes;
    const recon = Buffer.alloc(rowBytes);
    for (let i = 0; i < rowBytes; i++) {
      const a = i >= bppIn ? recon[i - bppIn] : 0;
      const b = prev[i];
      const c = i >= bppIn ? prev[i - bppIn] : 0;
      let v = row[i];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
      recon[i] = v;
    }
    recon.copy(prev);
    let o = y * width * 4;
    if (colourType === 6) {
      recon.copy(rgba, o);
    } else if (colourType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[o++] = recon[x * 3];
        rgba[o++] = recon[x * 3 + 1];
        rgba[o++] = recon[x * 3 + 2];
        rgba[o++] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = recon[x];
        rgba[o++] = g;
        rgba[o++] = g;
        rgba[o++] = g;
        rgba[o++] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0; x < width; x++) {
        const g = recon[x * 2];
        rgba[o++] = g;
        rgba[o++] = g;
        rgba[o++] = g;
        rgba[o++] = recon[x * 2 + 1];
      }
    } else if (colourType === 3) {
      if (!palette) throw new Error('palette image without PLTE');
      for (let x = 0; x < width; x++) {
        const idx = recon[x];
        rgba[o++] = palette[idx * 3];
        rgba[o++] = palette[idx * 3 + 1];
        rgba[o++] = palette[idx * 3 + 2];
        rgba[o++] = transparency && idx < transparency.length ? transparency[idx] : 255;
      }
    } else {
      throw new Error('unsupported colour type ' + colourType);
    }
  }
  return { width, height, rgba };
}

// ---- Filter one row with filter f, writing the filtered bytes into out
// and returning the sum of absolute values of the signed bytes. ----
function filterRowInto(
  cur: Buffer,
  prev: Buffer,
  bpp: number,
  f: number,
  out: Buffer,
): number {
  let score = 0;
  for (let i = 0; i < cur.length; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev[i];
    const upLeft = i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (f === 1) pred = left;
    else if (f === 2) pred = up;
    else if (f === 3) pred = (left + up) >> 1;
    else if (f === 4) pred = paeth(left, up, upLeft);
    const v = (cur[i] - pred) & 0xff;
    out[i] = v;
    score += v < 128 ? v : 256 - v;
  }
  return score;
}

// ---- Filter all rows. mode 'auto' picks, per row, the filter with the
// smallest sum of absolute values; 'sticky' does the same but keeps the
// previous row's filter unless another beats it by 5% (switching filters
// breaks the runs deflate matches across rows); a fixed mode uses one
// filter for every row. ----
function filterWith(
  pixels: Buffer, // encoded pixel bytes, height rows of rowBytes each
  width: number,
  height: number,
  bpp: number,
  mode: number | 'auto' | 'sticky',
): Buffer {
  const rowBytes = width * bpp;
  const out = Buffer.alloc(height * (rowBytes + 1));
  const prev = Buffer.alloc(rowBytes);
  const cur = Buffer.alloc(rowBytes);
  const trial = Buffer.alloc(rowBytes);
  const scores = [0, 0, 0, 0, 0];
  let prevFilter = 0;
  for (let y = 0; y < height; y++) {
    pixels.copy(cur, 0, y * rowBytes, (y + 1) * rowBytes);
    if (mode === 'auto' || mode === 'sticky') {
      let bestFilter = 0;
      let bestScore = Infinity;
      let bestRow: Buffer | null = null;
      for (let f = 0; f <= 4; f++) {
        const score = filterRowInto(cur, prev, bpp, f, trial);
        scores[f] = score;
        if (score < bestScore) {
          bestScore = score;
          bestFilter = f;
          bestRow = Buffer.from(trial);
        }
      }
      if (mode === 'sticky' && scores[prevFilter] <= bestScore * 1.05) {
        bestFilter = prevFilter;
        filterRowInto(cur, prev, bpp, bestFilter, trial);
        bestRow = Buffer.from(trial);
      }
      prevFilter = bestFilter;
      out[y * (rowBytes + 1)] = bestFilter;
      (bestRow as Buffer).copy(out, y * (rowBytes + 1) + 1);
    } else {
      filterRowInto(cur, prev, bpp, mode, trial);
      out[y * (rowBytes + 1)] = mode;
      trial.copy(out, y * (rowBytes + 1) + 1);
    }
    cur.copy(prev);
  }
  return out;
}

// ---- Encode RGBA pixels as a PNG, picking the smallest colour type. ----
function encodePng(width: number, height: number, rgba: Buffer): Buffer {
  const count = width * height;
  const seen = new Map<number, number>();
  let allGrey = true;
  let allOpaque = true;
  for (let i = 0; i < count; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (seen.size <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      if (!seen.has(key)) seen.set(key, seen.size);
    }
  }

  let colourType: number;
  let bpp: number;
  let pixels: Buffer;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;

  // Grey first: a grey value keeps neighbouring pixels numerically
  // close, so filters and deflate compress it far better than palette
  // indices (whose order is arbitrary) ever could.
  if (allGrey && allOpaque) {
    colourType = 0;
    bpp = 1;
    pixels = Buffer.alloc(count);
    for (let i = 0; i < count; i++) pixels[i] = rgba[i * 4];
  } else if (allGrey) {
    colourType = 4;
    bpp = 2;
    pixels = Buffer.alloc(count * 2);
    for (let i = 0; i < count; i++) {
      pixels[i * 2] = rgba[i * 4];
      pixels[i * 2 + 1] = rgba[i * 4 + 3];
    }
  } else if (seen.size <= 256) {
    // Palette: one index byte per pixel. Entries are sorted by luminance
    // so that similar colours get nearby indices and the row filters
    // see smooth runs instead of jumps.
    colourType = 3;
    bpp = 1;
    const entries = [...seen.keys()].map((key) => ({
      key,
      r: (key >>> 24) & 0xff,
      g: (key >>> 16) & 0xff,
      b: (key >>> 8) & 0xff,
      a: key & 0xff,
    }));
    entries.sort(
      (p, q) =>
        0.299 * p.r + 0.587 * p.g + 0.114 * p.b - (0.299 * q.r + 0.587 * q.g + 0.114 * q.b) ||
        p.r - q.r ||
        p.g - q.g ||
        p.b - q.b ||
        p.a - q.a,
    );
    const remap = new Map<number, number>();
    palette = Buffer.alloc(entries.length * 3);
    const alphas: number[] = new Array(entries.length).fill(255);
    entries.forEach((e, idx) => {
      remap.set(e.key, idx);
      palette[idx * 3] = e.r;
      palette[idx * 3 + 1] = e.g;
      palette[idx * 3 + 2] = e.b;
      alphas[idx] = e.a;
    });
    let lastOpaque = -1;
    for (let i = 0; i < alphas.length; i++) if (alphas[i] !== 255) lastOpaque = i;
    if (lastOpaque >= 0) trns = Buffer.from(alphas.slice(0, lastOpaque + 1));
    pixels = Buffer.alloc(count);
    for (let i = 0; i < count; i++) {
      const key =
        ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>>
        0;
      pixels[i] = remap.get(key) as number;
    }
  } else if (allOpaque) {
    colourType = 2;
    bpp = 3;
    pixels = Buffer.alloc(count * 3);
    for (let i = 0; i < count; i++) {
      pixels[i * 3] = rgba[i * 4];
      pixels[i * 3 + 1] = rgba[i * 4 + 1];
      pixels[i * 3 + 2] = rgba[i * 4 + 2];
    }
  } else {
    colourType = 6;
    bpp = 4;
    pixels = rgba;
  }

  // Try every filter strategy and keep the smallest deflated stream.
  // Ranking is done with a level-6 deflate (fast, and its order tracks
  // the level-9 order closely); the best three are run at level 9, which
  // keeps the whole set well inside the 60-second wall budget.
  const modes = ['auto', 'sticky', 0, 1, 2, 3, 4] as const;
  const ranked = modes
    .map((mode) => {
      const filtered = filterWith(pixels, width, height, bpp, mode);
      const quick = deflateSync(filtered, { level: 6 });
      return { filtered, quickLen: quick.length };
    })
    .sort((a, b) => a.quickLen - b.quickLen);
  let deflated: Buffer | null = null;
  let bestFiltered: Buffer | null = null;
  for (const cand of ranked.slice(0, 3)) {
    const full = deflateSync(cand.filtered, { level: 9, memLevel: 9 });
    if (!deflated || full.length < deflated.length) {
      deflated = full;
      bestFiltered = cand.filtered;
    }
  }
  // One last try on the winning stream: the filtered strategy sometimes
  // squeezes a little more out of already-filtered data.
  if (bestFiltered) {
    const alt = deflateSync(bestFiltered, {
      level: 9,
      memLevel: 9,
      strategy: constants.Z_FILTERED,
    });
    if (alt.length < (deflated as Buffer).length) deflated = alt;
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colourType;
  const parts: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
  ];
  if (palette) parts.push(pngChunk('PLTE', palette));
  if (trns) parts.push(pngChunk('tRNS', trns));
  parts.push(pngChunk('IDAT', deflated));
  parts.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---- Driver: one screenshot per directory under the input root. ----
for (const id of readdirSync(INPUT_DIR).sort()) {
  const src = readFileSync(join(INPUT_DIR, id, 'image.png'));
  const { width, height, rgba } = decodePng(src);
  const out = encodePng(width, height, rgba);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
