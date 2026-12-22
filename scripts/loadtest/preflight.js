#!/usr/bin/env node
/**
 * Yük testindən ƏVVƏL yoxlama: test production-a, ödənişli Mapbox-a və ya real istifadəçilərə toxunmasın.
 * Heç nə yazmır, heç bir gizli dəyəri çap etmir (yalnız var / yox və ünvanların adı).
 *   heroku run -a <staging> -- node scripts/loadtest/preflight.js
 */
const fs = require('fs');
const path = require('path');

const E = process.env;
const rows = [];
const add = (level, name, detail) => rows.push({ level, name, detail });
const host = (u) => { try { return new URL(u).host; } catch (_) { return ''; } };

(async () => {
  const mongo = E.MONGODB_URI || '';
  add(/(staging|stg|loadtest)/i.test(mongo) ? 'OK' : 'STOP', 'MongoDB staging veritabanı', /(staging|stg|loadtest)/i.test(mongo) ? 'ünvanda staging var' : 'ünvanda "staging" yoxdur');
  add(E.JWT_ACCESS_SECRET ? 'OK' : 'STOP', 'JWT_ACCESS_SECRET', E.JWT_ACCESS_SECRET ? 'var' : 'yoxdur');
  add(E.ADMIN_PASSWORD ? 'OK' : 'UYARI', 'ADMIN_PASSWORD', E.ADMIN_PASSWORD ? 'var' : 'yoxdur: server CPU / RAM ölçülməyəcək');
  add(/^rediss?:/.test(E.REDIS_URL || '') ? 'OK' : 'STOP', 'REDIS_URL', E.REDIS_URL ? 'var' : 'yoxdur');

  const osrm = host(E.OSRM_URL || '');
  if (!osrm) add('UYARI', 'OSRM_URL', 'yoxdur: sifarişlər xəritə serverini yoxlamayacaq');
  else if (/baras-map-55b9/i.test(osrm)) add('STOP', 'OSRM_URL', `PRODUCTION xəritə serveri: ${osrm}`);
  else add('OK', 'OSRM_URL', osrm);
  const mapbox = Boolean(E.MAPBOX_TOKEN || E.MAPBOX_SERVER_TOKEN) && E.ROUTE_MAPBOX_FALLBACK !== 'false';
  add(mapbox ? 'STOP' : 'OK', 'Mapbox ehtiyat yolu', mapbox ? 'AÇIQDIR: ROUTE_MAPBOX_FALLBACK=false təyin edin' : 'söndürülüb');
  add(String(E.ETA_PROVIDER || '').toLowerCase() === 'mapbox' ? 'STOP' : 'OK', 'ETA_PROVIDER', E.ETA_PROVIDER || '(boş)');
  const push = Object.keys(E).filter((k) => /FIREBASE.*SERVICE_ACCOUNT/i.test(k) && E[k]);
  add(push.length ? 'UYARI' : 'OK', 'Firebase push', push.length ? 'AÇIQDIR (saxta hesablarda token yoxdur, bildiriş getmir)' : 'söndürülüb');

  const fresh = fs.existsSync(path.join(__dirname, '../../src/services/driverPresence.service.js'));
  add(fresh ? 'OK' : 'STOP', 'Yeni backend kodu', fresh ? 'quraşdırılıb' : 'KÖHNƏ kod: baras-duzeltmeler.zip staging-ə deploy edilməyib');

  if (osrm && !/baras-map-55b9/i.test(osrm)) {
    const headers = E.OSRM_KEY ? { 'x-osrm-key': E.OSRM_KEY } : {};
    try {
      const r = await fetch(`${E.OSRM_URL.replace(/\/+$/, '')}/route/v1/driving/49.8671,40.4093;49.8531,40.3777?overview=false`, { headers, signal: AbortSignal.timeout(15000) });
      add(r.status === 200 ? 'OK' : 'STOP', 'Marşrut cavabı', `HTTP ${r.status}${r.status === 401 ? ' (OSRM_KEY eyni deyil)' : ''}`);
      const st = await fetch(`${E.OSRM_URL.replace(/\/+$/, '')}/styles/day.json`, { signal: AbortSignal.timeout(15000) }).then((x) => (x.ok ? x.text() : '')).catch(() => '');
      if (!st) add('UYARI', 'Xəritə stili', 'oxunmadı: karo testi işləməyəcək');
      else add(/baras-map-55b9/i.test(st) ? 'STOP' : 'OK', 'Xəritə stili', /baras-map-55b9/i.test(st) ? 'PUBLIC_URL production-u göstərir' : 'test ünvanı');
    } catch (e) { add('STOP', 'Marşrut cavabı', `cavab yoxdur (${e.name})`); }
  }
  try {
    const { createClient } = require('redis');
    const c = createClient({ url: E.REDIS_URL, socket: E.REDIS_URL.startsWith('rediss://') ? { tls: true, rejectUnauthorized: false } : {} });
    c.on('error', () => {});
    await c.connect();
    const info = String(await c.sendCommand(['INFO']));
    const g = (k) => ((new RegExp(`^${k}:(.*)$`, 'm').exec(info) || [])[1] || '?').trim();
    add('OK', 'Redis', `versiya ${g('redis_version')}, limit ${g('maxmemory_human')}, bağlantı limiti ${g('maxclients')}`);
    await c.quit();
  } catch (e) { add('STOP', 'Redis', `qoşulmadı (${e.code || e.name})`); }
  try {
    const { MongoClient } = require('mongodb');
    const m = await MongoClient.connect(mongo, { serverSelectionTimeoutMS: 10000 });
    let extra = '';
    try { const s = await m.db('admin').command({ serverStatus: 1 }); extra = `, bağlantı ${s.connections.current} açıq / ${s.connections.available} boş`; } catch (_) { /* icazə yoxdur */ }
    add('OK', 'MongoDB', `qoşuldu${extra}`);
    await m.close();
  } catch (e) { add('STOP', 'MongoDB', `qoşulmadı (${e.code || e.name})`); }

  rows.forEach((r) => console.log(`${r.level.padEnd(6)} ${r.name}: ${r.detail}`));
  const stop = rows.filter((r) => r.level === 'STOP').length;
  console.log(stop ? `\nHAZIR DEYİL: ${stop} STOP var, testi başlatmayın.` : '\nHAZIRDIR: testə başlamaq olar.');
  process.exit(stop ? 1 : 0);
})();
