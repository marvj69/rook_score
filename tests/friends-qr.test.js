'use strict';
/* The invite code people scan to join a table (play/qr.js).

   Nothing here needs a package. The checks read a code back with a small
   reader written separately from the encoder: it finds the fixed patterns from
   the standard's own tables, takes the mask from the format word, undoes it,
   collects the bytes, proves every block's error correction by its syndromes
   and parses the message. The fixtures further down were also read back by
   two outside decoders (jsQR and ZXing) and matched module for module against
   a second encoder (npm qrcode, level M, byte mode, same mask) when they were
   made. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const QR = require('../play/qr.js');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'play', 'qr.js'), 'utf8');

// Straight from the standard (ISO/IEC 18004), for versions 1 to 10 at level M. None of it is computed here.
const CAPACITY = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213]; // bytes in byte mode
const TOTAL_CODEWORDS = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
const REMAINDER_BITS = [0, 7, 7, 7, 7, 7, 0, 0, 0, 0];
const EC_PER_BLOCK = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BLOCK_COUNT = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
const ALIGNMENT = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
// The format word for level M and masks 0 to 7, most significant bit first.
const FORMAT_M = [
  '101010000010010', '101000100100101', '101111001111100', '101101101001011',
  '100010111111001', '100000011001110', '100111110010111', '100101010100000'
];
const VERSION_WORD = { 7: 0x07C94, 8: 0x085BC, 9: 0x09A99, 10: 0x0A4D3 };
const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x, y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
  (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0,
  (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0
];
const FINDER = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111'];
const SMALL_SQUARE = ['11111', '10001', '10101', '10001', '11111'];

const rowsOf = m => m.map(row => row.join(''));
const versionOf = m => (m.length - 17) / 4;
const utf8 = text => Array.from(Buffer.from(text, 'utf8'));

// The same generator every run, so a failure can be found again.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PLAIN = Array.from('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~:/?#[]@!$&()*+,;=% ');
const MIXED = PLAIN.concat(Array.from('éßñΩж€♠日本語한😀🂡'));
function randomText(rand, bytes, pool) {
  let s = '';
  for (let tries = 0; tries < 2000 && Buffer.byteLength(s) < bytes; tries++) {
    const c = pool[Math.floor(rand() * pool.length)];
    if (Buffer.byteLength(s + c) <= bytes) s += c;
  }
  return s;
}

// Where the fifteen format bits sit, least significant first: [copy by the top-left corner, copy split over the other two].
function formatCells(n) {
  const first = [];
  const second = [];
  for (let i = 0; i < 15; i++) {
    first.push(i < 6 ? [8, i] : i === 6 ? [8, 7] : i === 7 ? [8, 8] : i === 8 ? [7, 8] : [14 - i, 8]);
    second.push(i < 8 ? [n - 1 - i, 8] : [8, n - 15 + i]);
  }
  return [first, second];
}
const readWord = (m, cells) => cells.reduce((word, c, i) => word | m[c[1]][c[0]] << i, 0);
const toBits = (word, len) => word.toString(2).padStart(len, '0');

function alignmentCentres(v) {
  const at = ALIGNMENT[v - 1];
  const out = [];
  at.forEach(cy => at.forEach(cx => {
    const last = at[at.length - 1];
    const onFinder = (cx === 6 && cy === 6) || (cx === last && cy === 6) || (cx === 6 && cy === last);
    if (!onFinder) out.push([cx, cy]);
  }));
  return out;
}

// True where a module belongs to a fixed pattern or to format/version information.
function reservedMap(v) {
  const n = 17 + 4 * v;
  const r = [];
  for (let y = 0; y < n; y++) r.push(new Array(n).fill(false));
  const rect = (x0, y0, x1, y1) => { for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) r[y][x] = true; };
  rect(0, 0, 8, 8);
  rect(n - 8, 0, n - 1, 8);
  rect(0, n - 8, 8, n - 1);
  rect(6, 0, 6, n - 1);
  rect(0, 6, n - 1, 6);
  alignmentCentres(v).forEach(c => rect(c[0] - 2, c[1] - 2, c[0] + 2, c[1] + 2));
  if (v >= 7) { rect(n - 11, 0, n - 9, 5); rect(0, n - 11, 5, n - 9); }
  return r;
}

// The data modules in the order the standard fills them.
function dataPath(v) {
  const n = 17 + 4 * v;
  const reserved = reservedMap(v);
  const cells = [];
  let up = true;
  for (let col = n - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let k = 0; k < n; k++) {
      const y = up ? n - 1 - k : k;
      if (!reserved[y][col]) cells.push([col, y]);
      if (!reserved[y][col - 1]) cells.push([col - 1, y]);
    }
    up = !up;
  }
  return cells;
}

// Arithmetic in GF(256) by tables, a different route from the encoder's bit-by-bit multiply.
const EXP = [];
const LOG = [];
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11D; }
const gfMul = (a, b) => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0);
// A block is sound when it is zero at each of the first `ec` powers of two.
function syndromes(block, ec) {
  const out = [];
  for (let j = 0; j < ec; j++) out.push(block.reduce((acc, c) => gfMul(acc, EXP[j]) ^ c, 0));
  return out;
}

function readFormat(m) {
  const cells = formatCells(m.length);
  const first = readWord(m, cells[0]);
  const second = readWord(m, cells[1]);
  assert.equal(first, second, 'the two copies of the format word agree');
  const mask = FORMAT_M.indexOf(toBits(first, 15));
  assert.notEqual(mask, -1, 'the format word is one of the eight for level M: ' + toBits(first, 15));
  return { word: first, mask };
}

// Reads a code back to its bytes, checking everything on the way.
function decode(m) {
  const n = m.length;
  const v = versionOf(m);
  assert.ok(Number.isInteger(v) && v >= 1 && v <= 10, 'a version from 1 to 10');
  const mask = readFormat(m).mask;
  const cells = dataPath(v);
  const total = TOTAL_CODEWORDS[v - 1];
  assert.equal(cells.length, total * 8 + REMAINDER_BITS[v - 1], 'data modules in version ' + v);
  const bits = cells.map(c => m[c[1]][c[0]] ^ (MASKS[mask](c[0], c[1]) ? 1 : 0));
  assert.ok(bits.slice(total * 8).every(b => b === 0), 'the spare bits after the last byte are light before masking');
  const stream = [];
  for (let i = 0; i < total; i++) stream.push(parseInt(bits.slice(i * 8, i * 8 + 8).join(''), 2));

  const count = BLOCK_COUNT[v - 1];
  const ec = EC_PER_BLOCK[v - 1];
  const dataTotal = total - count * ec;
  const short = Math.floor(dataTotal / count);
  const longOnes = dataTotal % count;
  const blocks = [];
  for (let b = 0; b < count; b++) blocks.push({ len: short + (b >= count - longOnes ? 1 : 0), d: [], e: [] });
  let k = 0;
  for (let i = 0; i <= short; i++) blocks.forEach(b => { if (i < b.len) b.d.push(stream[k++]); });
  for (let i = 0; i < ec; i++) blocks.forEach(b => b.e.push(stream[k++]));
  assert.equal(k, total);
  blocks.forEach((b, i) => {
    assert.ok(syndromes(b.d.concat(b.e), ec).every(s => s === 0), 'block ' + i + ' of version ' + v + ' carries valid error correction');
  });

  const data = [].concat(...blocks.map(b => b.d));
  const dbits = [].concat(...data.map(byte => Array.from(toBits(byte, 8), Number)));
  let at = 0;
  const take = len => { const val = parseInt(dbits.slice(at, at + len).join(''), 2); at += len; return val; };
  assert.equal(take(4), 4, 'byte mode');
  const length = take(v < 10 ? 8 : 16);
  assert.ok(length <= CAPACITY[v - 1]);
  const bytes = [];
  for (let i = 0; i < length; i++) bytes.push(take(8));
  // After the message: up to four zero bits, zeros to the end of the byte, then 0xEC and 0x11 in turn.
  const terminator = Math.min(4, dbits.length - at);
  assert.equal(take(terminator) || 0, 0, 'terminator');
  while (at % 8) assert.equal(take(1), 0, 'zero fill to a whole byte');
  for (let pad = 0xEC; at < dbits.length; pad ^= 0xFD) assert.equal(take(8), pad, 'pad bytes');
  assert.equal(n, 17 + 4 * v);
  return { version: v, mask, bytes, text: Buffer.from(bytes).toString('utf8') };
}

// The four penalty rules, written out the long way. `noBalance` leaves out the fourth (the share of dark modules).
function penalty(m, noBalance) {
  const n = m.length;
  let score = 0;
  const lines = [];
  for (let i = 0; i < n; i++) { lines.push(m[i]); lines.push(m.map(row => row[i])); }
  const A = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const B = A.slice().reverse();
  lines.forEach(line => {
    let run = 1;
    for (let i = 1; i <= n; i++) {
      if (i < n && line[i] === line[i - 1]) { run++; continue; }
      if (run >= 5) score += 3 + (run - 5);
      run = 1;
    }
    for (let i = 0; i + 11 <= n; i++) {
      const window = line.slice(i, i + 11);
      if (window.every((b, j) => b === A[j]) || window.every((b, j) => b === B[j])) score += 40;
    }
  });
  let dark = 0;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    dark += m[y][x];
    if (x + 1 < n && y + 1 < n && m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) score += 3;
  }
  // 45% to 55% dark costs nothing, each further 5% costs ten.
  let k = 0;
  while (Math.abs(dark * 100 - n * n * 50) >= (k + 1) * 5 * n * n) k++;
  return score + (noBalance ? 0 : 10 * k);
}

// The same code as it would look under another mask, with that mask's format word.
function remask(m, from, to) {
  const v = versionOf(m);
  const out = m.map(row => row.slice());
  dataPath(v).forEach(c => {
    if (MASKS[from](c[0], c[1]) !== MASKS[to](c[0], c[1])) out[c[1]][c[0]] ^= 1;
  });
  formatCells(m.length).forEach(cells => cells.forEach((c, i) => { out[c[1]][c[0]] = Number(FORMAT_M[to][14 - i]); }));
  return out;
}

// Remainder of dividing one bit polynomial by another.
function polyMod(value, gen) {
  const top = 31 - Math.clz32(gen);
  for (let i = 31 - Math.clz32(value); value && i >= top; i = 31 - Math.clz32(value)) value ^= gen << (i - top);
  return value;
}

const FIXTURES = [
  {
    text: 'Rook',
    version: 1,
    mask: 0,
    rows: [
      '111111100010001111111',
      '100000101000001000001',
      '101110100101001011101',
      '101110100101101011101',
      '101110101101101011101',
      '100000100111001000001',
      '111111101010101111111',
      '000000000100000000000',
      '101010100110100010010',
      '000010001001010100111',
      '000010100011011101011',
      '110101001101110110011',
      '100000111111011100001',
      '000000001100001000100',
      '111111100100100011011',
      '100000100110001000010',
      '101110101110101010011',
      '101110100101010101110',
      '101110101101011101001',
      '100000100001110111010',
      '111111101111011100111'
    ]
  },
  {
    text: 'Gr\u00fc\u00dfe \u65e5\u672c\u8a9e \ud83d\ude00',
    version: 2,
    mask: 2,
    rows: [
      '1111111001110000001111111',
      '1000001000001001001000001',
      '1011101011010100101011101',
      '1011101010010110101011101',
      '1011101010001011001011101',
      '1000001010110000001000001',
      '1111111010101010101111111',
      '0000000011101100000000000',
      '1011111001000000001111100',
      '1010100011010110011011001',
      '0111001000111110011010110',
      '1001010101000111010101100',
      '0011011100110000000010101',
      '1011010001101110100110110',
      '1010011010100000011001011',
      '1001000110001101111000110',
      '1010101011101000111111011',
      '0000000011000001100011001',
      '1111111001111000101010111',
      '1000001010010001100011100',
      '1011101010110000111110011',
      '1011101011101101010010111',
      '1011101011100110100000101',
      '1000001000101100011100001',
      '1111111010101011100101111'
    ]
  },
  {
    text: 'https://marvj69.github.io/rook_score/play.html#join=K7QM4X',
    version: 4,
    mask: 2,
    rows: [
      '111111100010110011111011101111111',
      '100000100111011111101110101000001',
      '101110101010110010001111101011101',
      '101110101011101011100011101011101',
      '101110101000010100001101001011101',
      '100000101011010111101010101000001',
      '111111101010101010101010101111111',
      '000000001111101100101100000000000',
      '101111100000001101111000101111100',
      '010010001110101010111011001101101',
      '111001100110000111000110111010110',
      '110010011010101010000101000011111',
      '111000110110000000011000010111000',
      '000001001010101111010001001001011',
      '110000111001011001000100111101010',
      '110011010110101010111110111101100',
      '010100101110110001010001010111001',
      '010101011001101010111101001101101',
      '100000111100100100100000100110110',
      '101000000100101000001111110111111',
      '001111101000001100000010110011000',
      '100010001001010101111001011000101',
      '100010100110101100101010111010010',
      '100111000100010100000101010011101',
      '101100100001110011011011111110001',
      '000000001100011011111001100010111',
      '111111100100111110001001101010110',
      '100000101111000010000101100011111',
      '101110101101011011110010111111011',
      '101110101001001111011101110011111',
      '101110101010011101001010101101100',
      '100000100110101110011110001010100',
      '111111101101001101110010110100010'
    ]
  },
  {
    text: 'https://rook-score.vercel.app/play.html#join=ABCDEF',
    version: 4,
    mask: 2,
    rows: [
      '111111100000000000011011001111111',
      '100000100110100100101110001000001',
      '101110101000101100001110001011101',
      '101110101001100100100111001011101',
      '101110101101111110001101101011101',
      '100000101001111001110000101000001',
      '111111101010101010101010101111111',
      '000000001110101010111111000000000',
      '101111100110011011010011101111100',
      '110100010010111011111101101101111',
      '111010111110111101000100011010110',
      '000000010110110101111111100011110',
      '001011100101101110000111100111000',
      '101110011011100100100101001000011',
      '100111111011101111100000011001110',
      '111101011010110100011110111010100',
      '111101110011011111001011110110001',
      '000000001010100010111101011101101',
      '001001100110000110100000000110110',
      '010001001110100100011101011111100',
      '000011100110111100110111110111011',
      '111001010111110110001001001001001',
      '100110111100101000001010000100010',
      '100000000011000010001111001001111',
      '100011111110100001000011111110000',
      '000000001010001011110110100010101',
      '111111100011111101001001101010110',
      '100000101110010011101111100011100',
      '101110101100011010000110111111000',
      '101110101100111101101101010010011',
      '101110101100101110000001001100100',
      '100000100001000100101100001011100',
      '111111101110000101100011101101010'
    ]
  },
  {
    text: 'From version seven on a code also carries its version number, twice: 0123456789 ABCDEFGHJKLMNPQRSTUVWXYZ23456789.',
    version: 7,
    mask: 2,
    rows: [
      '111111100101010011010010010001111000101111111',
      '100000100111110010010111100100000001001000001',
      '101110101101111001010000101110111101001011101',
      '101110101011110111101010110001000001101011101',
      '101110101010100100101111100010111111101011101',
      '100000101100111010101000101100000000001000001',
      '111111101010101010101010101010101010101111111',
      '000000001111001001111000111111111101100000000',
      '101111100101000000101111111000000011001111100',
      '110101001000010011110000110100110000110100111',
      '100110111010010110100111001101010110111101010',
      '110101011101101110111000001011111000100001101',
      '101110100000101101101101010100110000010000010',
      '010001011101110010011100110100100001110011110',
      '010011110001101100100001101111010011111100110',
      '011000000110111110010101100101111100010111101',
      '000011111010011100101001101001110001010001011',
      '001011010110001100001100010101100101100010111',
      '101100101101011101001011100101000010011100110',
      '110111000011000100110000111010111110110111100',
      '010111111100100001101111101000100101111111100',
      '111010001111011010111000100111101000100010111',
      '110110101001011101001010100101000001101010010',
      '110010001010011010001000111111111110100011100',
      '110111111111001111001111101101000000111110011',
      '011001001001101100111110100110100001000001000',
      '110011101001111011100000001011010110010011010',
      '111110000101110100101000111011111101110100110',
      '101011111111111110101001111101110010110110000',
      '011110011011001010100110110010110100101101100',
      '100110110010111010101001101001001110110001010',
      '000001001001001101000010100111101101001011110',
      '110110110110111001100001111100000110100000011',
      '110111000011111011001100110001101101101000101',
      '000010111001011010100010100110011010010111100',
      '011110001010100100100111111011111111011101100',
      '100110110000001010111111101000000000111111111',
      '000000001010011101001000111001101001100011001',
      '111111100010100001011010100000001000101011010',
      '100000101010110111111000100110011011100011110',
      '101110101001111011001111100000100010111110000',
      '101110101010101100010010110000111001101110111',
      '101110101000011000111101101001000111101000110',
      '100000100101000010001010011011101101100001100',
      '111111101110100110010010101100010101101110010'
    ]
  }
];

const SAMPLES = FIXTURES.map(f => f.text).concat(CAPACITY.map((bytes, i) => 'v' + (i + 1) + ' ' + 'x'.repeat(bytes - 3 - String(i + 1).length)));

test('fixtures: the exact codes two outside decoders and a second encoder confirmed', () => {
  assert.ok(FIXTURES.length >= 3);
  FIXTURES.forEach(f => {
    const m = QR.matrix(f.text);
    assert.deepEqual(rowsOf(m), f.rows, f.text);
    assert.equal(versionOf(m), f.version);
    const back = decode(m);
    assert.equal(back.text, f.text);
    assert.equal(back.mask, f.mask);
  });
  assert.deepEqual(FIXTURES.map(f => f.version), [1, 2, 4, 4, 7]);
});

test('a matrix is square, 17 + 4 x version on a side, rows of 0 and 1, and a fresh copy each time', () => {
  SAMPLES.forEach(text => {
    const m = QR.matrix(text);
    assert.ok(Array.isArray(m));
    assert.ok(Number.isInteger(versionOf(m)));
    m.forEach(row => {
      assert.ok(Array.isArray(row));
      assert.equal(row.length, m.length);
      row.forEach(b => assert.ok(b === 0 || b === 1));
    });
    const again = QR.matrix(text);
    assert.deepEqual(again, m);
    assert.notEqual(again, m);
    again[0][0] = 0;
    assert.equal(QR.matrix(text)[0][0], 1);
  });
  assert.deepEqual(CAPACITY.map((bytes, i) => QR.matrix('x'.repeat(bytes)).length), CAPACITY.map((bytes, i) => 17 + 4 * (i + 1)));
});

test('finder patterns with light separators, timing patterns, the dark module and alignment patterns', () => {
  SAMPLES.forEach(text => {
    const m = QR.matrix(text);
    const n = m.length;
    const v = versionOf(m);
    const cut = (x0, y0, size) => m.slice(y0, y0 + size).map(row => row.slice(x0, x0 + size).join(''));
    [[0, 0], [n - 7, 0], [0, n - 7]].forEach(c => assert.deepEqual(cut(c[0], c[1], 7), FINDER, 'finder at ' + c));
    for (let i = 0; i < 8; i++) {
      // The light ring round each finder, on the sides that face into the code.
      assert.equal(m[7][i], 0); assert.equal(m[i][7], 0);
      assert.equal(m[7][n - 1 - i], 0); assert.equal(m[i][n - 8], 0);
      assert.equal(m[n - 8][i], 0); assert.equal(m[n - 1 - i][7], 0);
    }
    for (let i = 8; i <= n - 9; i++) {
      assert.equal(m[6][i], i % 2 === 0 ? 1 : 0, 'row timing at ' + i);
      assert.equal(m[i][6], i % 2 === 0 ? 1 : 0, 'column timing at ' + i);
    }
    assert.equal(m[n - 8][8], 1, 'the dark module');
    const centres = alignmentCentres(v);
    assert.equal(centres.length, v === 1 ? 0 : v < 7 ? 1 : 6);
    centres.forEach(c => assert.deepEqual(cut(c[0] - 2, c[1] - 2, 5), SMALL_SQUARE, 'alignment at ' + c));
    if (v > 1) assert.deepEqual(centres[centres.length - 1], [n - 7, n - 7]);
  });
});

test('format information: two matching copies, a valid BCH word, level M, and the mask that was applied', () => {
  const seen = new Set();
  const rand = rng(7);
  const texts = SAMPLES.slice();
  for (let i = 0; i < 150; i++) texts.push(randomText(rand, 1 + Math.floor(rand() * 60), MIXED));
  texts.forEach(text => {
    const m = QR.matrix(text);
    const f = readFormat(m);
    const raw = f.word ^ 0x5412;
    assert.equal(polyMod(raw, 0x537), 0, 'divisible by the format generator');
    assert.equal(raw >>> 13, 0, 'level M is written 00');
    assert.equal((raw >>> 10) & 7, f.mask);
    // The mask it names is the one on the data: only then does the message read back.
    assert.deepEqual(decode(m).bytes, utf8(text));
    seen.add(f.mask);
  });
  assert.equal(polyMod(0x5412 ^ 0x5412 ^ 1, 0x537), 1, 'the check itself notices a wrong bit');
  assert.ok(seen.size >= 6, 'many different masks get chosen: ' + Array.from(seen).sort().join(','));
});

test('the mask chosen is the first with the lowest penalty of all eight', () => {
  const rand = rng(11);
  const texts = SAMPLES.slice();
  for (let i = 0; i < 60; i++) texts.push(randomText(rand, Math.floor(rand() * 214), i % 2 ? MIXED : PLAIN));
  texts.forEach(text => {
    const m = QR.matrix(text);
    const chosen = readFormat(m).mask;
    const scores = MASKS.map((unused, k) => penalty(remask(m, chosen, k)));
    assert.deepEqual(remask(m, chosen, chosen), m);
    assert.equal(chosen, scores.indexOf(Math.min(...scores)), 'penalties ' + scores.join(' ') + ' for ' + JSON.stringify(text));
  });
});

test('the mask choice counts the share of dark modules, and takes the first of two equal best', () => {
  const masksOf = text => {
    const m = QR.matrix(text);
    const chosen = readFormat(m).mask;
    const others = MASKS.map((unused, k) => remask(m, chosen, k));
    return { chosen, scores: others.map(o => penalty(o)), unbalanced: others.map(o => penalty(o, true)) };
  };
  // Texts found by search where leaving the dark share out would pick another mask.
  ['partner trump deal 306', 'Rook card nest friends 506', 'play card card 194', 'trump trick kitty 434'].forEach(text => {
    const r = masksOf(text);
    assert.equal(r.chosen, r.scores.indexOf(Math.min(...r.scores)), text);
    assert.notEqual(r.chosen, r.unbalanced.indexOf(Math.min(...r.unbalanced)), 'the dark share decides for ' + JSON.stringify(text));
  });
  // Texts found by search where two masks score the same lowest penalty.
  ['deal join partner 232', 'partner friends 555', 'nest trick card 511', 'nest 124'].forEach(text => {
    const r = masksOf(text);
    const best = Math.min(...r.scores);
    assert.ok(r.scores.filter(score => score === best).length >= 2, 'a tie for ' + JSON.stringify(text) + ': ' + r.scores.join(' '));
    assert.equal(r.chosen, r.scores.indexOf(best), text);
  });
});

test('version information is written twice from version 7 and not before', () => {
  CAPACITY.forEach((bytes, i) => {
    const v = i + 1;
    const m = QR.matrix('x'.repeat(bytes));
    const n = m.length;
    if (v < 7) return;
    let topRight = 0;
    let bottomLeft = 0;
    for (let bit = 0; bit < 18; bit++) {
      const a = n - 11 + bit % 3;
      const b = Math.floor(bit / 3);
      topRight |= m[b][a] << bit;
      bottomLeft |= m[a][b] << bit;
    }
    assert.equal(topRight, VERSION_WORD[v], 'version ' + v + ' top right');
    assert.equal(bottomLeft, VERSION_WORD[v], 'version ' + v + ' bottom left');
    assert.equal(topRight >>> 12, v);
    assert.equal(polyMod(topRight, 0x1F25), 0);
  });
  // Below version 7 those modules are ordinary data: the reader above already counted them as such.
  assert.equal(dataPath(6).length, TOTAL_CODEWORDS[5] * 8 + 7);
});

test('the smallest version that fits is chosen: 14, 26, 42, 62, 84, 106, 122, 152, 180, 213 bytes', () => {
  CAPACITY.forEach((bytes, i) => {
    const v = i + 1;
    const full = 'a'.repeat(bytes);
    assert.equal(versionOf(QR.matrix(full)), v, bytes + ' bytes fit version ' + v);
    assert.deepEqual(decode(QR.matrix(full)).bytes, utf8(full));
    if (v < 10) {
      assert.equal(versionOf(QR.matrix(full + 'a')), v + 1, (bytes + 1) + ' bytes need version ' + (v + 1));
      assert.deepEqual(decode(QR.matrix(full + 'a')).bytes, utf8(full + 'a'));
    }
    if (v > 1) assert.equal(versionOf(QR.matrix('a'.repeat(CAPACITY[i - 1] + 1))), v);
  });
  assert.equal(versionOf(QR.matrix('')), 1);
  assert.deepEqual(decode(QR.matrix('')).bytes, []);
  // It is bytes that count, not characters.
  assert.equal(versionOf(QR.matrix('é'.repeat(7))), 1);
  assert.equal(versionOf(QR.matrix('é'.repeat(8))), 2);
  assert.equal(versionOf(QR.matrix('😀'.repeat(53))), 10);
  assert.equal(QR.MAX_BYTES, 213);
});

test('a text that is too long throws a clear Error', () => {
  const tooLong = [/too long/, /214 bytes/, /213/];
  [() => QR.matrix('a'.repeat(214)), () => QR.svg('a'.repeat(214)), () => QR.matrix('é'.repeat(107))].forEach(fn => {
    assert.throws(fn, err => err instanceof Error && tooLong.every(re => re.test(err.message)));
  });
  assert.throws(() => QR.matrix('😀'.repeat(54)), /too long \(216 bytes/);
  assert.throws(() => QR.matrix('a'.repeat(5000)), /too long/);
  assert.doesNotThrow(() => QR.matrix('a'.repeat(213)));
});

test('invite links and hundreds of random texts of every length read back exactly', () => {
  const rand = rng(2026);
  const texts = [
    'https://marvj69.github.io/rook_score/play.html#join=K7QM4X',
    'https://rook-score.vercel.app/play.html#join=ABCDEF',
    'http://localhost:3000/play.html#join=234567',
    'Grüße aus Köln', '日本語のテキスト', '🂡 Rook! 😀', 'line\nbreak\ttab\u0000nul'
  ];
  const CODE = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let i = 0; i < 100; i++) {
    let code = '';
    for (let k = 0; k < 6; k++) code += CODE[Math.floor(rand() * 32)];
    texts.push((i % 2 ? 'https://marvj69.github.io/rook_score' : 'https://rook-score.vercel.app') + '/play.html#join=' + code);
  }
  for (let bytes = 0; bytes <= 213; bytes++) {
    texts.push(randomText(rand, bytes, PLAIN));
    texts.push(randomText(rand, bytes, MIXED));
  }
  const versions = new Set();
  texts.forEach(text => {
    const back = decode(QR.matrix(text));
    assert.deepEqual(back.bytes, utf8(text), JSON.stringify(text));
    assert.equal(back.text, text);
    assert.equal(back.version, CAPACITY.findIndex(c => back.bytes.length <= c) + 1);
    versions.add(back.version);
  });
  assert.equal(versions.size, 10);
  assert.ok(texts.length > 500);
});

test('the reader in this file is strict: one wrong module anywhere in the data or the format word is caught', () => {
  [FIXTURES[0], FIXTURES[2], FIXTURES[4]].forEach(f => {
    const m = QR.matrix(f.text);
    const cells = dataPath(f.version).concat(...formatCells(m.length));
    assert.ok(cells.length > 200);
    cells.forEach(c => {
      const wrong = m.map(row => row.slice());
      wrong[c[1]][c[0]] ^= 1;
      assert.throws(() => decode(wrong), assert.AssertionError, 'module ' + c + ' of version ' + f.version);
    });
    assert.equal(decode(m).text, f.text);
  });
});

test('text is written as UTF-8, with U+FFFD for half a surrogate pair as browsers do', () => {
  ['\u007f\u0080߿ࠀ￿𐀀􏿿', '\ud83d', 'a\udc00b', 'x\ud800', '\udc00\ud800'].forEach(text => {
    assert.deepEqual(decode(QR.matrix(text)).bytes, Array.from(new TextEncoder().encode(text)), JSON.stringify(text));
  });
  assert.deepEqual(decode(QR.matrix(12345)).bytes, utf8('12345'));
});

// The dark modules an SVG paints, as a grid of the whole picture including its quiet zone.
function paintedBy(svg) {
  const side = Number(/viewBox="0 0 (\d+) \1"/.exec(svg)[1]);
  const d = /<path fill="#000" d="([^"]*)"\/>/.exec(svg)[1];
  const grid = [];
  for (let y = 0; y < side; y++) grid.push(new Array(side).fill(0));
  const step = /M(\d+) (\d+)h(\d+)v1h-(\d+)z/y;
  let used = 0;
  for (let hit = step.exec(d); hit; hit = step.exec(d)) {
    assert.equal(hit[3], hit[4]);
    for (let x = Number(hit[1]); x < Number(hit[1]) + Number(hit[3]); x++) {
      assert.equal(grid[Number(hit[2])][x], 0, 'nothing is painted twice');
      grid[Number(hit[2])][x] = 1;
    }
    used = step.lastIndex;
  }
  assert.equal(used, d.length, 'the whole path is runs of dark modules');
  return grid;
}

test('svg: one path of dark modules on a white square, four light modules all round by default', () => {
  SAMPLES.forEach(text => {
    const m = QR.matrix(text);
    const n = m.length;
    const svg = QR.svg(text);
    const side = n + 8;
    assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + side + ' ' + side + '"'));
    assert.ok(svg.endsWith('</svg>'));
    const open = svg.slice(0, svg.indexOf('>') + 1);
    assert.match(open, / shape-rendering="crispEdges"/);
    assert.match(open, / role="img"/);
    assert.match(open, / aria-label="QR code"/);
    assert.doesNotMatch(open, / (width|height)=/);
    assert.doesNotMatch(svg, /title/i);
    assert.equal(svg.split('<path').length, 2);
    assert.equal(svg.split('<rect').length, 2);
    assert.ok(svg.includes('<rect width="' + side + '" height="' + side + '" fill="#fff"/><path fill="#000" d="M'));
    const grid = paintedBy(svg);
    assert.deepEqual(grid.slice(4, 4 + n).map(row => row.slice(4, 4 + n)), m);
    assert.equal([].concat(...grid).reduce((a, b) => a + b, 0), [].concat(...m).reduce((a, b) => a + b, 0), 'the quiet zone is empty');
    assert.equal(QR.svg(text, {}), svg);
    assert.equal(QR.svg(text, null), svg);
  });
});

test('svg: size and margin options, and junk options fall back safely', () => {
  const text = 'https://rook-score.vercel.app/play.html#join=ABCDEF';
  const m = QR.matrix(text);
  const n = m.length;
  const plain = QR.svg(text);
  const sized = QR.svg(text, { size: 240 });
  assert.ok(sized.includes('viewBox="0 0 ' + (n + 8) + ' ' + (n + 8) + '" width="240" height="240" shape-rendering'));
  assert.equal(sized.replace(' width="240" height="240"', ''), plain);
  assert.ok(QR.svg(text, { size: 96.5 }).includes(' width="96.5" height="96.5" '));
  [0, -5, NaN, Infinity, '96', 'big', '"><script>', null, undefined, true, [], {}].forEach(size => assert.equal(QR.svg(text, { size }), plain, String(size)));

  [0, 1, 2, 10].forEach(margin => {
    const svg = QR.svg(text, { margin });
    assert.ok(svg.includes('viewBox="0 0 ' + (n + 2 * margin) + ' ' + (n + 2 * margin) + '"'));
    assert.deepEqual(paintedBy(svg).slice(margin, margin + n).map(row => row.slice(margin, margin + n)), m);
  });
  assert.equal(QR.svg(text, { margin: 2.7 }), QR.svg(text, { margin: 2 }));
  [-1, NaN, Infinity, '3', 'wide', '"><script>', null, undefined, true, [], {}].forEach(margin => assert.equal(QR.svg(text, { margin }), plain, String(margin)));
  assert.equal(QR.svg(text, { size: 240, margin: 4 }), sized);
});

test('the file keeps to the play page rules and works as a plain browser script', () => {
  assert.doesNotMatch(SOURCE, /hover/i);
  assert.ok(!SOURCE.includes(' title="'));
  assert.ok(!SOURCE.includes('savedGames'));
  assert.doesNotMatch(SOURCE, /'(localOnly:|custom|rook)/);
  assert.doesNotMatch(SOURCE, /\?\.|\?\?|\.at\(|structuredClone|\bawait\b|\bclass\b/);
  assert.match(SOURCE, /'use strict';/);
  assert.ok(SOURCE.split('\n').length <= 250, 'stays compact: ' + SOURCE.split('\n').length + ' lines');
  assert.deepEqual(Object.keys(QR).sort(), ['MAX_BYTES', 'matrix', 'svg']);

  // No module system and no globals but `self`, as on the page: it must hang itself on self.QR and need nothing else.
  const page = {};
  page.self = page;
  vm.runInNewContext(SOURCE, page);
  assert.deepEqual(Object.keys(page).sort(), ['QR', 'self']);
  // Arrays made in there are not this file's arrays, so compare them row by row as strings.
  FIXTURES.forEach(f => assert.deepEqual(Array.from(page.QR.matrix(f.text), row => Array.from(row).join('')), f.rows));
  assert.equal(page.QR.svg(FIXTURES[2].text, { size: 200 }), QR.svg(FIXTURES[2].text, { size: 200 }));
  // A look-behind in a pattern stops the whole script loading on iPhones older than iOS 16.4.
  assert.doesNotMatch(SOURCE, /\(\?<[=!]/);
});
