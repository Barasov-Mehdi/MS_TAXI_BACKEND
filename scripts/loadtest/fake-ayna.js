/**
 * Yük testi üçün saxta AYNA serveri (yalnız web dyno-nun içində, 127.0.0.1:3998). Tətbiq kodu bunu YÜKLƏMİR.
 * Config Vars: NODE_OPTIONS = -r /app/scripts/loadtest/fake-ayna.js   (test bitəndə silin, yoxsa növbəti deploy alınmaz)
 */
if (/^web\./.test(process.env.DYNO || '') && /(staging|stg|loadtest)/i.test(process.env.MONGODB_URI || '')) {
  const srv = require('http').createServer((q, s) => { q.resume(); q.on('end', () => setTimeout(() => s.end('{}'), 50)); });
  const open = () => srv.listen(3998, '127.0.0.1');
  srv.on('error', () => setTimeout(open, 2000).unref()); // digər proses tutub: o ölsə bu açılır
  srv.unref();
  open();
}
