/**
 * Şəhərlərarası səfər: avtomobilin oturacaq sxemləri.
 *
 * Hər sxem real düzülüşü sıralarla təsvir edir (öndən arxaya). Sıradakı yer:
 *   pos: 'L' (sol) | 'C' (orta) | 'R' (sağ) — Azərbaycanda sükan soldadır, sürücü ön sıranın solundadır.
 *   code: oturacağın sabit kodu (rezervasiya bu kodla aparılır).
 * Sürücü oturacağı ('D') heç vaxt rezerv edilmir.
 *
 * Qanuni tutum = sxemdəki sərnişin oturacaqlarının sayı. Admin limiti bundan çox ola bilməz.
 */
const DRIVER_SEAT = 'D';

const LAYOUTS = {
  SEDAN_5: {
    id: 'SEDAN_5',
    title: 'Sedan / hetçbek (4 sərnişin)',
    rows: [
      [{ code: 'D', pos: 'L' }, { code: 'FR', pos: 'R' }],
      [{ code: 'RL', pos: 'L' }, { code: 'RM', pos: 'C' }, { code: 'RR', pos: 'R' }],
    ],
  },
  MINIVAN_7: {
    id: 'MINIVAN_7',
    title: 'Miniven, 7 yer (6 sərnişin)',
    rows: [
      [{ code: 'D', pos: 'L' }, { code: 'FR', pos: 'R' }],
      [{ code: 'ML', pos: 'L' }, { code: 'MR', pos: 'R' }],
      [{ code: 'RL', pos: 'L' }, { code: 'RM', pos: 'C' }, { code: 'RR', pos: 'R' }],
    ],
  },
  MINIVAN_8: {
    id: 'MINIVAN_8',
    title: 'Miniven, 8 yer (7 sərnişin)',
    rows: [
      [{ code: 'D', pos: 'L' }, { code: 'FR', pos: 'R' }],
      [{ code: 'ML', pos: 'L' }, { code: 'MM', pos: 'C' }, { code: 'MR', pos: 'R' }],
      [{ code: 'RL', pos: 'L' }, { code: 'RM', pos: 'C' }, { code: 'RR', pos: 'R' }],
    ],
  },
};

// Oturacaqların adları (tətbiqlərdə göstərmək üçün; tətbiq öz dilində də yaza bilər)
const SEAT_LABELS = {
  D: 'Sürücü',
  FR: 'Ön sərnişin',
  ML: 'Orta sıra sol',
  MM: 'Orta sıra orta',
  MR: 'Orta sıra sağ',
  RL: 'Arxa sol',
  RM: 'Arxa orta',
  RR: 'Arxa sağ',
};

function getLayout(id) {
  return LAYOUTS[id] || null;
}

/** Sxemin sərnişin oturacaqlarının kodları (sürücü xaric), öndən arxaya. */
function passengerSeatCodes(layout) {
  const out = [];
  (layout ? layout.rows : []).forEach((row) => row.forEach((s) => { if (s.code !== DRIVER_SEAT) out.push(s.code); }));
  return out;
}

/** Qanuni sərnişin tutumu: sxem + (varsa) texniki pasportdakı yer sayı. */
function legalCapacity(layout, vehicle) {
  const bySchema = passengerSeatCodes(layout).length;
  const seats = vehicle && Number(vehicle.seats);
  // Vehicle.seats sərnişin yerləri kimi saxlanılır (standart 4); qeyri-real dəyərlər nəzərə alınmır
  if (Number.isInteger(seats) && seats >= 1 && seats < bySchema) return seats;
  return bySchema;
}

/** Avtomobil üçün sxem: admin seçibsə o, yoxsa yer sayına görə. */
function layoutForVehicle(vehicle) {
  const chosen = vehicle && vehicle.intercity && vehicle.intercity.layout;
  if (chosen && LAYOUTS[chosen]) return LAYOUTS[chosen];
  const seats = Number(vehicle && vehicle.seats) || 4;
  if (seats >= 7) return LAYOUTS.MINIVAN_8;
  if (seats >= 6) return LAYOUTS.MINIVAN_7;
  return LAYOUTS.SEDAN_5;
}

/** Tətbiqlər üçün sxem (adlarla). */
function publicLayout(layout) {
  if (!layout) return null;
  return {
    id: layout.id,
    title: layout.title,
    rows: layout.rows.map((row) => row.map((s) => ({ code: s.code, pos: s.pos, label: SEAT_LABELS[s.code] || s.code, driver: s.code === DRIVER_SEAT }))),
  };
}

module.exports = {
  DRIVER_SEAT,
  LAYOUTS,
  SEAT_LABELS,
  getLayout,
  passengerSeatCodes,
  legalCapacity,
  layoutForVehicle,
  publicLayout,
};
