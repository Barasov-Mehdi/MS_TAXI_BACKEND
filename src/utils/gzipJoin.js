/**
 * Hazır sıxılmış parçalardan BİR gzip cavabı yığmaq.
 *
 * Xəritə bölgələri (mapSigns) hər sorğuda fərqli kombinasiyada istənir. Hər dəfə yenidən gzip etmək prosessorun demək olar
 * bütün vaxtını alırdı (ölçülüb: 9 bölgə ~100 ms). Burada hər parça bir dəfə sıxılır (deflate, Z_FULL_FLUSH — bayt sərhədində
 * bitir və əvvəlki parçaya istinad etmir), cavab isə parçaların ardıcıl birləşməsidir. Nəticə adi, tək üzvlü gzip-dir:
 * yoxlama cəmi (CRC-32) parçaların cəmlərindən hesablanır (zlib-in crc32_combine alqoritmi).
 */
const zlib = require('zlib');

const TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = zlib.crc32 || ((buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
});

const times = (mat, vec) => {
  let sum = 0;
  for (let i = 0, v = vec; v; i += 1, v >>>= 1) if (v & 1) sum ^= mat[i];
  return sum >>> 0;
};
/** SHIFT[n] — CRC-ni 2^n sıfır bayt irəli aparan matris (bir dəfə hesablanır). */
const SHIFT = (() => {
  const square = (m) => m.map((v) => times(m, v));
  let m = [0xedb88320, ...Array.from({ length: 31 }, (_, i) => (1 << i) >>> 0)]; // 1 bit
  m = square(square(square(m))); // 8 bit
  const out = [];
  for (let i = 0; i < 32; i += 1) {
    out.push(m);
    m = square(m);
  }
  return out;
})();
/** crc(A + B), len — B-nin sıxılmamış uzunluğu. */
function crcCombine(a, b, len) {
  let c = a;
  for (let i = 0, n = len; n; i += 1, n = Math.floor(n / 2)) if (n & 1) c = times(SHIFT[i], c);
  return (c ^ b) >>> 0;
}

/** Mətn → parça { z: sıxılmış, crc, len }. */
function segment(text) {
  const raw = Buffer.from(text, 'utf8');
  return { z: zlib.deflateRawSync(raw, { level: 6, finishFlush: zlib.constants.Z_FULL_FLUSH }), crc: crc32(raw), len: raw.length };
}
/** Bir neçə parça → bir parça (yenidən sıxılmadan). */
function join(parts) {
  let crc = 0;
  let len = 0;
  for (const p of parts) {
    crc = crcCombine(crc, p.crc, p.len);
    len += p.len;
  }
  return { z: Buffer.concat(parts.map((p) => p.z)), crc, len };
}

const HEAD = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff]);
const END = Buffer.from([0x03, 0x00]); // boş son blok
function gzip(parts) {
  const all = join(parts);
  const tail = Buffer.alloc(8);
  tail.writeUInt32LE(all.crc, 0);
  tail.writeUInt32LE(all.len >>> 0, 4);
  return Buffer.concat([HEAD, all.z, END, tail]);
}

module.exports = { segment, join, gzip };
