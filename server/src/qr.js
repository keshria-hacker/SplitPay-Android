/* SplitPay Gateway — a small QR encoder (byte mode, level M, versions 1–13).
 *
 * The payer page (WS-5) has to work with JavaScript disabled, so its QR codes
 * cannot come from the app's client-side encoder. The gateway is deliberately
 * dependency-free, so this is the smallest thing that covers the case:
 *
 *   - one byte-mode segment (any UTF-8 text a UPI link can contain)
 *   - error correction level M (a receipt QR is not a billboard QR)
 *   - versions 1–13, i.e. up to 331 bytes — four times the longest UPI link
 *     this server builds
 *   - automatic mask selection by the standard penalty rules
 *
 * Output is a module matrix plus an inline SVG string. Nothing here touches
 * the network, the filesystem or a DOM.
 *
 * Reference: ISO/IEC 18004. The block table is the level-M structure from
 * Table 9 (total codewords, data codewords, EC codewords per block, blocks).
 */

const VERSIONS_M = [
  // [total codewords, data codewords, EC per block, blocks]
  [26, 16, 10, 1],   // 1
  [44, 28, 16, 1],   // 2
  [70, 44, 26, 1],   // 3
  [100, 64, 18, 2],  // 4
  [134, 86, 24, 2],  // 5
  [172, 108, 16, 4], // 6
  [196, 124, 18, 4], // 7
  [242, 154, 22, 4], // 8
  [292, 182, 22, 5], // 9
  [346, 216, 26, 5], // 10
  [404, 254, 30, 5], // 11
  [466, 290, 22, 8], // 12
  [532, 334, 22, 9], // 13
];

/** Alignment-pattern centre coordinates per version (version 1 has none). */
const ALIGN_CENTRES = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
];

const MODE_BYTE = 0b0100;
const EC_M_BITS = 0b00;

// ─── GF(256), polynomial 0x11d ────────────────────────────────────

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

/** Generator polynomial for `degree` error-correction codewords. */
function generatorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

/** Remainder of data · x^degree divided by the generator polynomial. */
function rsRemainder(data, degree) {
  const gen = generatorPoly(degree);
  const work = new Uint8Array(data.length + degree);
  work.set(data);
  for (let i = 0; i < data.length; i++) {
    const factor = work[i];
    if (factor === 0) continue;
    for (let j = 1; j < gen.length; j++) work[i + j] ^= gfMul(gen[j], factor);
  }
  return work.slice(data.length);
}

// ─── bit stream ───────────────────────────────────────────────────

const bitLength = n => {
  let len = 0;
  while (n) { len++; n >>>= 1; }
  return len;
};

/** BCH(15, 5) format information for level M and a mask. */
function formatBits(mask) {
  const data = (EC_M_BITS << 3) | mask;
  let rem = data << 10;
  while (bitLength(rem) - bitLength(0x537) >= 0) rem ^= 0x537 << (bitLength(rem) - bitLength(0x537));
  return ((data << 10) | rem) ^ 0x5412;
}

/** BCH(18, 6) version information (versions 7 and above). */
function versionBits(version) {
  let rem = version << 12;
  while (bitLength(rem) - bitLength(0x1f25) >= 0) rem ^= 0x1f25 << (bitLength(rem) - bitLength(0x1f25));
  return (version << 12) | rem;
}

class BitWriter {
  constructor() {
    this.bits = [];
  }

  put(value, length) {
    for (let i = length - 1; i >= 0; i--) this.bits.push((value >>> i) & 1);
  }

  get length() {
    return this.bits.length;
  }

  toBytes() {
    const out = new Uint8Array(Math.ceil(this.bits.length / 8));
    this.bits.forEach((bit, i) => {
      if (bit) out[i >> 3] |= 0x80 >> (i & 7);
    });
    return out;
  }
}

/** Bytes of the encoded text that fits a version's data capacity. */
function dataCapacity(version) {
  const [, dataCodewords] = VERSIONS_M[version - 1];
  return dataCodewords;
}

function chooseVersion(byteLength) {
  for (let version = 1; version <= VERSIONS_M.length; version++) {
    const countBits = version < 10 ? 8 : 16;
    const needed = 4 + countBits + byteLength * 8;
    if (needed <= dataCapacity(version) * 8) return version;
  }
  throw new Error(`QR: ${byteLength} bytes exceeds the supported capacity`);
}

function encodeData(bytes, version) {
  const capacityBytes = dataCapacity(version);
  const writer = new BitWriter();
  writer.put(MODE_BYTE, 4);
  writer.put(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) writer.put(byte, 8);

  // Terminator, then pad to a whole byte, then the alternating pad bytes.
  const capacityBits = capacityBytes * 8;
  writer.put(0, Math.min(4, capacityBits - writer.length));
  while (writer.length % 8 !== 0) writer.put(0, 1);
  const out = Array.from(writer.toBytes());
  for (let pad = 0xec; out.length < capacityBytes; pad ^= 0xec ^ 0x11) out.push(pad);
  return out;
}

/** Split data codewords into blocks, add EC, then interleave per the spec. */
function interleave(codewords, version) {
  const [, dataCodewords, ecPerBlock, blocks] = VERSIONS_M[version - 1];
  const shortLength = Math.floor(dataCodewords / blocks);
  const longBlocks = dataCodewords % blocks;

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let b = 0; b < blocks; b++) {
    const length = shortLength + (b >= blocks - longBlocks ? 1 : 0);
    const block = Uint8Array.from(codewords.slice(offset, offset + length));
    offset += length;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, ecPerBlock));
  }

  const out = [];
  const longest = Math.max(...dataBlocks.map(b => b.length));
  for (let i = 0; i < longest; i++) {
    for (const block of dataBlocks) if (i < block.length) out.push(block[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const block of ecBlocks) out.push(block[i]);
  }
  return out;
}

// ─── matrix ───────────────────────────────────────────────────────

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  r => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r * c) % 3) + ((r + c) % 2)) % 2 === 0,
];

function blankMatrix(size) {
  return Array.from({ length: size }, () => new Array(size).fill(null));
}

function drawFinder(modules, row, col) {
  const size = modules.length;
  for (let r = -1; r <= 7; r++) {
    for (let c = -1; c <= 7; c++) {
      const rr = row + r;
      const cc = col + c;
      if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
      const dark =
        (r >= 0 && r <= 6 && (c === 0 || c === 6)) ||
        (c >= 0 && c <= 6 && (r === 0 || r === 6)) ||
        (r >= 2 && r <= 4 && c >= 2 && c <= 4);
      modules[rr][cc] = dark;
    }
  }
}

function drawAlignment(modules, centreRow, centreCol) {
  for (let r = -2; r <= 2; r++) {
    for (let c = -2; c <= 2; c++) {
      modules[centreRow + r][centreCol + c] =
        Math.max(Math.abs(r), Math.abs(c)) !== 1;
    }
  }
}

function drawFunctionPatterns(version) {
  const size = 17 + version * 4;
  const modules = blankMatrix(size);

  drawFinder(modules, 0, 0);
  drawFinder(modules, 0, size - 7);
  drawFinder(modules, size - 7, 0);

  // Timing patterns.
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    modules[6][i] = dark;
    modules[i][6] = dark;
  }

  // Alignment patterns, skipping the three that would sit on a finder.
  const centres = ALIGN_CENTRES[version - 1];
  for (const row of centres) {
    for (const col of centres) {
      const onFinder =
        (row <= 8 && col <= 8) ||
        (row <= 8 && col >= size - 9) ||
        (row >= size - 9 && col <= 8);
      if (!onFinder) drawAlignment(modules, row, col);
    }
  }

  // Reserve format areas (written after masking) and version areas.
  for (let i = 0; i < 9; i++) {
    if (modules[8][i] === null) modules[8][i] = false;
    if (modules[i][8] === null) modules[i][8] = false;
  }
  for (let i = 0; i < 8; i++) {
    modules[8][size - 1 - i] = false;
    modules[size - 1 - i][8] = false;
  }
  modules[size - 8][8] = true; // the always-dark module

  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const row = Math.floor(i / 3);
      const col = i % 3 + size - 8 - 3;
      modules[row][col] = dark;
      modules[col][row] = dark;
    }
  }
  return modules;
}

function placeData(modules, codewords, mask) {
  const size = modules.length;
  const maskFn = MASKS[mask];
  const bytes = codewords;
  let byteIndex = 0;
  let bitIndex = 7;
  let row = size - 1;
  let direction = -1;

  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--; // the vertical timing pattern is not a data column
    for (;;) {
      for (let c = 0; c < 2; c++) {
        const cc = col - c;
        if (modules[row][cc] !== null) continue;
        let dark = false;
        if (byteIndex < bytes.length) {
          dark = ((bytes[byteIndex] >>> bitIndex) & 1) === 1;
        }
        if (maskFn(row, cc)) dark = !dark;
        modules[row][cc] = dark;
        bitIndex--;
        if (bitIndex < 0) {
          bitIndex = 7;
          byteIndex++;
        }
      }
      row += direction;
      if (row < 0 || row >= size) {
        row -= direction;
        direction = -direction;
        break;
      }
    }
  }
}

function drawFormat(modules, mask) {
  const size = modules.length;
  const bits = formatBits(mask);
  for (let i = 0; i < 15; i++) {
    const dark = ((bits >>> i) & 1) === 1;
    // Around the top-left finder.
    if (i < 6) modules[i][8] = dark;
    else if (i < 8) modules[i + 1][8] = dark;
    else modules[size - 15 + i][8] = dark;

    // Split between the top-right and bottom-left finders.
    if (i < 8) modules[8][size - 1 - i] = dark;
    else if (i < 9) modules[8][15 - i - 1 + 1] = dark;
    else modules[8][15 - i - 1] = dark;
  }
  modules[size - 8][8] = true;
}

/** Standard penalty rules; used only to pick the most readable mask. */
function penalty(modules) {
  const size = modules.length;
  let score = 0;

  // Rule 1: runs of five or more same-coloured modules.
  const runs = line => {
    let total = 0;
    let run = 1;
    for (let i = 1; i < line.length; i++) {
      if (line[i] === line[i - 1]) {
        run++;
      } else {
        if (run >= 5) total += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) total += 3 + (run - 5);
    return total;
  };

  for (let i = 0; i < size; i++) {
    score += runs(modules[i]);
    score += runs(modules.map(row => row[i]));
  }

  // Rule 2: 2×2 blocks of one colour.
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        score += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 sequences with four light modules beside.
  const pattern = [true, false, true, true, true, false, true, false, false, false, false];
  const matches = line => {
    let total = 0;
    for (let i = 0; i + pattern.length <= line.length; i++) {
      let forward = true;
      let backward = true;
      for (let j = 0; j < pattern.length; j++) {
        if (line[i + j] !== pattern[j]) forward = false;
        const reversed = pattern[pattern.length - 1 - j];
        if (line[i + j] !== reversed) backward = false;
      }
      if (forward) total += 40;
      if (backward) total += 40;
    }
    return total;
  };

  for (let i = 0; i < size; i++) {
    score += matches(modules[i]);
    score += matches(modules.map(row => row[i]));
  }

  // Rule 4: deviation from a 50/50 balance of dark modules.
  let dark = 0;
  for (const row of modules) for (const cell of row) if (cell) dark++;
  const percent = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}

// ─── public API ───────────────────────────────────────────────────

/**
 * Encode `text` as a QR module matrix.
 * @param {string} text
 * @returns {{version:number, size:number, mask:number, modules:boolean[][]}}
 */
export function qrMatrix(text) {
  const bytes = Array.from(Buffer.from(String(text), 'utf8'));
  const version = chooseVersion(bytes.length);
  const codewords = interleave(encodeData(bytes, version), version);
  const base = drawFunctionPatterns(version);
  const size = base.length;

  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    // Every candidate starts from the same function patterns.
    const modules = base.map(row => row.slice());
    placeData(modules, codewords, mask);
    drawFormat(modules, mask);
    const score = penalty(modules);
    if (!best || score < best.score) best = { score, mask, modules };
  }

  return {
    version,
    size,
    mask: best.mask,
    modules: best.modules.map(row => row.map(Boolean)),
  };
}

const escapeAttr = value => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

/**
 * Inline SVG for `text` — no external request, no script, no data: URI.
 * White quiet zone and white background so it scans on a dark UI too.
 */
export function qrSvg(text, { scale = 4, border = 4, label = 'QR code' } = {}) {
  const { size, modules } = qrMatrix(text);
  const total = size + border * 2;
  const paths = [];
  for (let r = 0; r < size; r++) {
    let col = 0;
    while (col < size) {
      if (!modules[r][col]) { col++; continue; }
      let run = 1;
      while (col + run < size && modules[r][col + run]) run++;
      paths.push(`M${col + border} ${r + border}h${run}v1h${-run}z`);
      col += run;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" `
    + `width="${total * scale}" height="${total * scale}" role="img" `
    + `aria-label="${escapeAttr(label)}" shape-rendering="crispEdges">`
    + `<rect width="${total}" height="${total}" fill="#ffffff"/>`
    + `<path d="${paths.join('')}" fill="#000000"/></svg>`;
}
