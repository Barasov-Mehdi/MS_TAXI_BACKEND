/**
 * Yaddaşı BAYTLA məhdud keş (LRU + müddət). Dəyərlər sıxılmış yer tutan JSON buferi kimi saxlanılır (V8 heap-dən kənar).
 *
 * Səbəb (yük testi, 30.12.2026): marşrut, ev nömrəsi və naviqasiya xətti keşləri SAY ilə məhdud idi. Bir ev nömrəsi
 * kvadratı 770 KB, 3000 kvadrat 2,3 GB edə bilər, server isə cəmi 1 GB-dır: uzun işləyən server yaddaşı doldurub donurdu.
 */
class ByteCache {
  constructor({ maxBytes, ttlMs = 0 }) {
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
    this.bytes = 0;
    this.map = new Map(); // açar → { buf, exp }
  }

  get size() { return this.map.size; }

  get(key, now = Date.now()) {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.exp && now >= e.exp) { this.delete(key); return undefined; }
    this.map.delete(key); // ən son işlənən sona keçir
    this.map.set(key, e);
    return JSON.parse(e.buf.toString('utf8'));
  }

  set(key, value, { ttlMs = this.ttlMs, now = Date.now() } = {}) {
    this.delete(key);
    const buf = Buffer.from(JSON.stringify(value), 'utf8');
    if (buf.length > this.maxBytes / 4) return; // tək nəhəng cavab bütün keşi çıxarmasın
    this.map.set(key, { buf, exp: ttlMs > 0 ? now + ttlMs : 0 });
    this.bytes += buf.length + 200;
    for (const k of this.map.keys()) {
      if (this.bytes <= this.maxBytes) break;
      this.delete(k);
    }
  }

  delete(key) {
    const e = this.map.get(key);
    if (!e) return false;
    this.bytes -= e.buf.length + 200;
    return this.map.delete(key);
  }

  clear() {
    this.map.clear();
    this.bytes = 0;
  }
}

const mb = (name, d) => (Number(process.env[name]) > 0 ? Number(process.env[name]) : d) * 1e6;

module.exports = { ByteCache, mb };
