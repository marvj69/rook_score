/* The square code a host holds up so people in the same room can join by
   pointing a camera at it. It carries the invite link as plain bytes at
   error-correction level M (about 15% of the code may be unreadable), in the
   smallest of the first ten sizes that fits: an invite link needs size 3 or 4,
   and size 10 holds 213 bytes, far more than any link this page makes.

   Everything a table could give is worked out here instead, apart from the
   two short lists below, which the standard simply decrees. */
(function (root) {
  'use strict';

  // For sizes ("versions") 1 to 10 at level M: correction bytes per block, and how many blocks.
  const EC_LEN = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
  const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
  const MAX_VERSION = 10;

  // Whether a data module is flipped, for each of the eight masks.
  const MASKS = [
    (x, y) => (x + y) % 2,
    (x, y) => y % 2,
    (x, y) => x % 3,
    (x, y) => (x + y) % 3,
    (x, y) => ((x / 3 | 0) + (y / 2 | 0)) % 2,
    (x, y) => x * y % 2 + x * y % 3,
    (x, y) => (x * y % 2 + x * y % 3) % 2,
    (x, y) => ((x + y) % 2 + x * y % 3) % 2
  ];

  // A lone half of a surrogate pair cannot be written as UTF-8; like browsers, put U+FFFD there.
  function utf8(text) {
    const s = String(text);
    const out = [];
    for (let i = 0; i < s.length; i++) {
      let c = s.codePointAt(i);
      if (c > 0xFFFF) i++;
      else if (c >= 0xD800 && c <= 0xDFFF) c = 0xFFFD;
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xC0 | c >> 6, 0x80 | c & 63);
      else if (c < 0x10000) out.push(0xE0 | c >> 12, 0x80 | c >> 6 & 63, 0x80 | c & 63);
      else out.push(0xF0 | c >> 18, 0x80 | c >> 12 & 63, 0x80 | c >> 6 & 63, 0x80 | c & 63);
    }
    return out;
  }

  // Every module that is not part of a fixed pattern, in whole bytes.
  function totalCodewords(v) {
    const a = v < 2 ? 0 : (v / 7 | 0) + 2; // small squares along one side
    return (16 * v + 128) * v + 64 - (a ? (25 * a - 10) * a - 55 : 0) - (v < 7 ? 0 : 36) >> 3;
  }

  const dataCodewords = v => totalCodewords(v) - EC_LEN[v - 1] * BLOCKS[v - 1];
  // The mode and the length take 12 bits up to version 9 and 20 from version 10.
  const capacity = v => dataCodewords(v) - (v < 10 ? 2 : 3);
  const MAX_BYTES = capacity(MAX_VERSION);

  // Multiplication in the field the correction bytes live in (GF(256), polynomial 0x11D).
  function mul(a, b) {
    let z = 0;
    for (let i = 7; i >= 0; i--) {
      z = z << 1 ^ (z >>> 7) * 0x11D;
      z ^= (b >>> i & 1) * a;
    }
    return z;
  }

  // The correction bytes for one block: the remainder of dividing it by the generator of that length.
  function correction(data, len) {
    const gen = new Array(len).fill(0);
    gen[len - 1] = 1;
    for (let i = 0, r = 1; i < len; i++, r = mul(r, 2)) {
      for (let j = 0; j < len; j++) gen[j] = mul(gen[j], r) ^ (j + 1 < len ? gen[j + 1] : 0);
    }
    const rem = new Array(len).fill(0);
    data.forEach(b => {
      const f = b ^ rem.shift();
      rem.push(0);
      gen.forEach((g, i) => { rem[i] ^= mul(g, f); });
    });
    return rem;
  }

  // The message as the code stores it: header, bytes, padding, then split into blocks,
  // each with its correction bytes, and dealt out one byte from each block in turn.
  function codewords(bytes, v) {
    const cap = dataCodewords(v);
    const bits = [];
    const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push(val >>> i & 1); };
    put(4, 4);
    put(bytes.length, v < 10 ? 8 : 16);
    bytes.forEach(b => put(b, 8));
    put(0, Math.min(4, cap * 8 - bits.length));
    put(0, (8 - bits.length % 8) % 8);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => a << 1 | b, 0));
    for (let pad = 0xEC; data.length < cap; pad ^= 0xFD) data.push(pad);

    const count = BLOCKS[v - 1];
    const ecLen = EC_LEN[v - 1];
    const short = cap / count | 0;
    const blocks = [];
    for (let b = 0, at = 0; b < count; b++) {
      // The blocks that are one byte longer come last.
      const len = short + (b < count - cap % count ? 0 : 1);
      const d = data.slice(at, at + len);
      blocks.push({ d, e: correction(d, ecLen) });
      at += len;
    }
    const out = [];
    for (let i = 0; i <= short; i++) blocks.forEach(b => { if (i < b.d.length) out.push(b.d[i]); });
    for (let i = 0; i < ecLen; i++) blocks.forEach(b => out.push(b.e[i]));
    return out;
  }

  // A 15-bit or 18-bit word with its own error check (a BCH code): value, then the remainder by gen.
  function bch(value, gen, checkBits) {
    let rem = value;
    for (let i = 0; i < checkBits; i++) rem = rem << 1 ^ (rem >>> checkBits - 1) * gen;
    return value << checkBits | rem;
  }

  // Runs of five or more alike in a line, and anything that looks like the 1:1:3:1:1 of a corner square.
  function linePenalty(line) {
    let p = (line.match(/(?=10111010000|00001011101)/g) || []).length * 40;
    (line.match(/0{5,}|1{5,}/g) || []).forEach(run => { p += run.length - 2; });
    return p;
  }

  // The standard's score for how hard a masked code is to read; lower is better.
  function penalty(m) {
    const n = m.length;
    let p = 0, dark = 0;
    for (let i = 0; i < n; i++) {
      p += linePenalty(m[i].join('')) + linePenalty(m.map(row => row[i]).join(''));
      for (let x = 0; x < n; x++) {
        dark += m[i][x];
        if (i && x && m[i][x] === m[i][x - 1] && m[i][x] === m[i - 1][x] && m[i][x] === m[i - 1][x - 1]) p += 3;
      }
    }
    // Ten for every whole five percent the dark share is away from half.
    return p + (Math.abs(dark * 2 - n * n) * 10 / (n * n) | 0) * 10;
  }

  function build(bytes, v) {
    const n = 17 + 4 * v;
    const m = [];
    const fixed = []; // modules that belong to a pattern and so carry no data
    for (let y = 0; y < n; y++) { m.push(new Array(n).fill(0)); fixed.push(new Array(n).fill(0)); }
    const set = (x, y, dark) => { m[y][x] = dark ? 1 : 0; fixed[y][x] = 1; };
    const square = (cx, cy, r, darkAt) => {
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < n && y >= 0 && y < n) set(x, y, darkAt(Math.max(Math.abs(dx), Math.abs(dy))));
      }
    };

    for (let i = 0; i < n; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
    // The three corner squares, each with its light border.
    [[3, 3], [n - 4, 3], [3, n - 4]].forEach(c => square(c[0], c[1], 4, d => d !== 2 && d !== 4));
    // The small squares: none in version 1, one up to version 6, then a 3 by 3 grid less the three corners.
    const last = n - 7;
    const at = v < 2 ? [] : v < 7 ? [6, last] : [6, (6 + last) / 2, last];
    at.forEach((cy, i) => at.forEach((cx, j) => {
      if (!(i === 0 && j === 0) && !(i === 0 && cx === last) && !(cy === last && j === 0)) square(cx, cy, 2, d => d !== 1);
    }));
    if (v >= 7) {
      const word = bch(v, 0x1F25, 12);
      // The version number, for readers that cannot tell the size by measuring. Two copies.
      for (let i = 0; i < 18; i++) {
        set(n - 11 + i % 3, i / 3 | 0, word >>> i & 1);
        set(i / 3 | 0, n - 11 + i % 3, word >>> i & 1);
      }
    }
    // The format word says which correction level and mask were used; level M is 00. Two copies.
    const format = mask => {
      const word = bch(mask, 0x537, 10) ^ 0x5412;
      const bit = i => word >>> i & 1;
      for (let i = 0; i < 15; i++) {
        if (i < 8) { set(8, i < 6 ? i : i + 1, bit(i)); set(n - 1 - i, 8, bit(i)); }
        else { set(i < 9 ? 7 : 14 - i, 8, bit(i)); set(8, n - 15 + i, bit(i)); }
      }
      set(8, n - 8, 1);
    };
    format(0); // claims the squares before the data is laid around them

    // Data goes in two-wide columns from the right, snaking up and down, skipping the timing column.
    const data = codewords(bytes, v);
    let i = 0;
    for (let right = n - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < n; step++) for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = (right + 1 & 2) ? step : n - 1 - step;
        if (!fixed[y][x] && i < data.length * 8) { m[y][x] = data[i >>> 3] >>> 7 - (i & 7) & 1; i++; }
      }
    }

    const flip = mask => {
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (!fixed[y][x] && !MASKS[mask](x, y)) m[y][x] ^= 1;
    };
    let best = 0, bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      flip(mask);
      format(mask);
      const score = penalty(m);
      if (score < bestScore) { best = mask; bestScore = score; }
      flip(mask); // flipping twice puts it back
    }
    flip(best);
    format(best);
    return m;
  }

  // Rows of 0 and 1, top to bottom; 1 is a dark module. No quiet zone.
  function matrix(text) {
    const bytes = utf8(text);
    let v = 1;
    while (v <= MAX_VERSION && bytes.length > capacity(v)) v++;
    if (v > MAX_VERSION) throw new Error('QR: text too long (' + bytes.length + ' bytes, at most ' + MAX_BYTES + ')');
    return build(bytes, v);
  }

  // One path of dark runs on a white square. Without a size the picture fills whatever holds it.
  // Options that are not plain numbers are ignored, so nothing odd can reach the markup.
  function svg(text, opts) {
    const o = opts || {};
    const m = matrix(text);
    const margin = Number.isFinite(o.margin) && o.margin >= 0 ? Math.floor(o.margin) : 4;
    const side = m.length + 2 * margin;
    const px = Number.isFinite(o.size) && o.size > 0 ? ' width="' + o.size + '" height="' + o.size + '"' : '';
    let d = '';
    m.forEach((row, y) => {
      for (let x = 0; x < row.length; x++) {
        if (!row[x]) continue;
        let run = 1;
        while (row[x + run]) run++;
        d += 'M' + (x + margin) + ' ' + (y + margin) + 'h' + run + 'v1h-' + run + 'z';
        x += run;
      }
    });
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + side + ' ' + side + '"' + px +
      ' shape-rendering="crispEdges" role="img" aria-label="QR code">' +
      '<rect width="' + side + '" height="' + side + '" fill="#fff"/><path fill="#000" d="' + d + '"/></svg>';
  }

  const api = { matrix, svg, MAX_BYTES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.QR = api;
})(typeof self !== 'undefined' ? self : this);
