/**
 * "Yaxınlıqdakı sürücülər" — PUSH rejimi.
 *
 * Əvvəl hər açıq müştəri tətbiqi 15 san-dən bir (yük testində 8 san) `subscribe_nearby` göndərirdi: hər tətbiq üçün
 * ayrıca hadisə emalı + ayrıca cavab. 25 000 açıq tətbiqdə bu saniyədə ~1 700 hadisə deməkdir.
 *
 * İndi (yeni tətbiq `push: true` göndərir): tətbiq xəritə xanasının (~500 m) otağına qoşulur və server hər
 * NEARBY_PUSH_MS-də (default 10 san) YALNIZ ÖZ PROSESİNDƏ açıq olan xanalar üçün nəticəni bir dəfə hesablayır
 * (iki səviyyəli keş: proses + Redis, yəni bütün serverlərdə xana başına bir hesablama) və nəticə DƏYİŞİBSƏ
 * otağa bir dəfə yayır (io.local — Redis-ə yük düşmür, hər proses öz soketlərinə göndərir).
 * Dəyişməyibsə heç nə göndərilmir. İş həcmi tətbiq sayından yox, aktiv xana sayından asılıdır.
 *
 * Köhnə tətbiqlər (push bayrağı yoxdur) əvvəlki kimi sorğu-cavab işləyir.
 */
const location = require('../services/location.service');
const overload = require('../utils/overload');

const PUSH_MS = Number(process.env.NEARBY_PUSH_MS || 10000);
const BATCH = 25;
const ROOM_PREFIX = 'nb:';

let ioRef = null;
let timer = null;
let running = false;
const rooms = new Map(); // room -> { args, sig }

const sigOf = (drivers) => drivers.map((d) => `${d.id}:${d.latitude}:${d.longitude}:${d.busy ? 1 : 0}`).join('|');

async function subscribe(socket, payload) {
  const cell = location.nearbyCell(payload || {});
  if (!cell) {
    socket.emit('nearby_drivers', { drivers: [], push: true, intervalMs: PUSH_MS });
    return;
  }
  const room = ROOM_PREFIX + cell.key;
  if (socket.data.nbRoom && socket.data.nbRoom !== room) socket.leave(socket.data.nbRoom);
  socket.data.nbRoom = room;
  socket.join(room);
  if (!rooms.has(room)) rooms.set(room, { args: cell.args, sig: null });
  const drivers = await location.findNearbyDrivers(cell.args);
  socket.emit('nearby_drivers', { drivers, push: true, intervalMs: PUSH_MS });
}

function unsubscribe(socket) {
  if (socket.data.nbRoom) socket.leave(socket.data.nbRoom);
  socket.data.nbRoom = null;
}

async function pushRoom(room, entry) {
  const local = ioRef.of('/').adapter.rooms.get(room);
  if (!local || local.size === 0) {
    rooms.delete(room);
    return;
  }
  const drivers = await location.findNearbyDrivers(entry.args);
  const sig = sigOf(drivers);
  if (sig === entry.sig) return;
  entry.sig = sig;
  ioRef.local.to(room).emit('nearby_drivers', { drivers, push: true, intervalMs: PUSH_MS });
}

async function tick() {
  if (running || !ioRef) return;
  // Aşırı yükdə "yaxın sürücülər" yeniləməsi bir dövr buraxılır (müştəri köhnə mövqeləri bir az daha görür);
  // CPU sifariş və səfər əməliyyatlarına qalır.
  if (overload && typeof overload.isOverloaded === 'function' && overload.isOverloaded()) return;
  running = true;
  try {
    const list = [...rooms.entries()];
    // Çox xana olanda iş dövrün ~60%-inə bərabər yayılır: əvvəl hamısı ardıcıl, fasiləsiz hesablanırdı və hər 10 san-dən
    // bir CPU sıçrayışı sifariş sorğularını da gözlədirdi. Az xanada (≤ 2 dəstə) fasilə yoxdur.
    const batches = Math.ceil(list.length / BATCH);
    const pause = batches > 2 ? Math.min(500, Math.floor((PUSH_MS * 0.6) / batches)) : 0;
    for (let i = 0; i < list.length; i += BATCH) {
      if (i && pause) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => { setTimeout(r, pause).unref(); });
        if (!timer) break; // server dayanır
      }
      // eslint-disable-next-line no-await-in-loop
      await Promise.all(list.slice(i, i + BATCH).map(([room, entry]) => pushRoom(room, entry).catch(() => {})));
    }
  } finally {
    running = false;
  }
}

function start(io) {
  ioRef = io;
  if (timer || !(PUSH_MS > 0)) return;
  timer = setInterval(tick, PUSH_MS);
  if (timer.unref) timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, subscribe, unsubscribe, tick, PUSH_MS, _rooms: rooms };
