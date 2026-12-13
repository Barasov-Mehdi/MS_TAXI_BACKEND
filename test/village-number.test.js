/**
 * Bütün kəndi bir kliklə nömrələ — REAL Zaqatala məlumatı ilə (scripts/data/regions): "Yuxarı Tala".
 * Baza boşdur; admin-in əl ilə yazdığı bir ev var (Aydın Muradov 1) — toxunulmur, 1 nömrəsi təkrar verilmir.
 */
const mockWrites = { places: [], lines: [], houses: [], hidden: [] };
let mockExisting = [];
jest.mock('../src/models', () => ({
  KnownPlace: {
    find: jest.fn(() => {
      const o = { select: () => o, limit: () => o, lean: async () => mockExisting };
      return o;
    }),
    updateOne: jest.fn(async (f, u) => mockWrites.places.push(u)),
    bulkWrite: jest.fn(async (ops) => mockWrites.houses.push(...ops)),
    updateMany: jest.fn(async (f, u) => mockWrites.hidden.push(f)),
  },
  StreetLine: { bulkWrite: jest.fn(async (ops) => mockWrites.lines.push(...ops)) },
}));
jest.mock('../src/services/knownPlace.service', () => ({
  clearHouseCache: jest.fn(),
  clearSearchCache: jest.fn(),
  forgetHouseTileAt: jest.fn(),
  validPoint: (lat, lng) => ({ lat: Number(lat), lng: Number(lng) }),
  SETTLEMENT_MAX_M: { village: 2500, district: 4000, city: 15000 },
}));

const { numberVillage } = require('../src/services/villageNumber.service');

test('Yuxarı Tala: bütün kənd nömrələnir, küçə üzrə nömrələr təkrarsız', async () => {
  const r = await numberVillage({ village: 'Yuxarı Tala', city: 'Zaqatala' });
  expect(r.needChoice).toBe(false);
  expect(r.village).toMatchObject({ name: 'Yuxarı Tala', city: 'Zaqatala' });
  expect(r.counts.buildings).toBeGreaterThan(100);
  expect(r.counts.numbered).toBeGreaterThan(20);
  expect(r.counts.streets).toBeGreaterThan(0);
  const per = new Map();
  r.houses.forEach((h) => {
    if (!per.has(h.street)) per.set(h.street, []);
    per.get(h.street).push(h.number);
  });
  per.forEach((nums) => expect(new Set(nums).size).toBe(nums.length));
  // eslint-disable-next-line no-console
  console.log(
    `bina ${r.counts.buildings}, nömrələnən ${r.counts.numbered}, küçəsiz ${r.counts.unassigned}, küçələr:`,
    r.streets.map((s) => `${s.name} (${s.count})`).join(', ')
  );
  expect(mockWrites.houses).toHaveLength(0); // önbaxış — yazılmır
}, 120000);

test('əl ilə yazılmış ev toxunulmur, nömrəsi təkrar verilmir; apply bazaya yazır', async () => {
  const first = await numberVillage({ village: 'Yuxarı Tala', city: 'Zaqatala' });
  const st = first.streets[0];
  const h1 = first.houses.find((h) => h.street === st.name && h.number === '1');
  // Admin bu binanın yanında (3 m) əl ilə "1" yazıb
  mockExisting = [{ _id: 'm1', source: 'admin', active: true, street: st.name, houseNumber: '1', location: { coordinates: [h1.lng + 0.00003, h1.lat] } }];
  const r = await numberVillage({ village: 'Yuxarı Tala', city: 'Zaqatala', apply: true });
  expect(r.applied).toBe(true);
  const nums = r.houses.filter((h) => h.street === st.name).map((h) => h.number);
  expect(nums).not.toContain('1');
  expect(r.houses.find((h) => h.id === h1.id)).toBeUndefined();
  const w = mockWrites.houses[0].updateOne.update.$set;
  expect(w).toMatchObject({ village: 'Yuxarı Tala', city: 'Zaqatala', estimated: false, edited: true });
  expect(w.address).toBe('Yuxarı Tala, Zaqatala');
  expect(mockWrites.lines.length).toBeGreaterThan(0);
  mockExisting = [];
}, 120000);

test('küçəsiz evlər kənd adı ilə nömrələnə bilər', async () => {
  const r = await numberVillage({ village: 'Yuxarı Tala', city: 'Zaqatala', noStreet: 'village' });
  expect(r.counts.unassigned).toBe(0);
  const v = r.houses.filter((h) => h.street === 'Yuxarı Tala');
  expect(v.length).toBeGreaterThan(0);
  expect(v[0].number).toBe('1');
}, 120000);

test('həyətdəki kiçik tikililər (köşk, kamelya) nömrələnmir; admin "bu evdir" / "ev deyil" deyə bilər', async () => {
  const r = await numberVillage({ village: 'Yuxarı Tala', city: 'Zaqatala' });
  expect(r.counts.small).toBeGreaterThan(50);
  const ids = new Set(r.houses.map((h) => h.id));
  r.small.forEach((x) => expect(ids.has(x.id)).toBe(false));
  r.small.forEach((x) => expect(x.area).toBeLessThan(60));
  // eslint-disable-next-line no-console
  console.log(`kiçik tikili ${r.counts.small}, nömrələnən ${r.counts.numbered} (əvvəl hamısı sayılırdı)`);

  const one = r.small[0];
  const two = r.houses[0];
  const r2 = await numberVillage({ village: 'Yuxarı Tala', city: 'Zaqatala', includeIds: [one.id], excludeIds: [two.id] });
  const ids2 = new Set(r2.houses.map((h) => h.id));
  expect(r2.small.some((x) => x.id === one.id)).toBe(false);
  expect(ids2.has(two.id)).toBe(false);
  expect(r2.removed.map((x) => x.id)).toEqual([two.id]);

  const r3 = await numberVillage({ village: 'Yuxarı Tala', city: 'Zaqatala', skipSmall: false });
  expect(r3.counts.small).toBe(0);
  expect(r3.counts.numbered).toBeGreaterThan(r.counts.numbered);
}, 120000);

test('əvvəlki toplu nömrələmə (edited: true) yenidən düzəlir; əl ilə əlavə olunan və gizlədilən qalır', async () => {
  const base = await numberVillage({ village: 'Yuxarı Tala', city: 'Zaqatala' });
  const st = base.streets[0];
  const onSt = base.houses.filter((h) => h.street === st.name);
  const [a, b, c] = onSt;
  // Köhnə zip-in yazdığı kimi: hamısı edited: true, estimated: false, numberedBy yoxdur
  const old = (h, extra = {}) => ({ _id: h.id, osmId: `auto:${h.id}`, source: 'auto', edited: true, estimated: false, active: true, street: h.street, houseNumber: h.number, location: { coordinates: [h.lng, h.lat] }, ...extra });
  const smallNow = (await numberVillage({ village: 'Yuxarı Tala', city: 'Zaqatala' })).small[0];
  mockExisting = [
    old(a),
    old(b, { active: false }), // admin gizlədib
    { _id: 'adm', source: 'admin', active: true, street: st.name, houseNumber: '777', location: { coordinates: [c.lng, c.lat + 0.00002] } }, // əl ilə
    { _id: smallNow.id, osmId: `auto:${smallNow.id}`, source: 'auto', edited: true, estimated: false, active: true, street: 'X', houseNumber: '9', location: { coordinates: [smallNow.lng, smallNow.lat] } },
  ];
  mockWrites.hidden.length = 0;
  const r = await numberVillage({ village: 'Yuxarı Tala', city: 'Zaqatala', apply: true });
  const ids = new Set(r.houses.map((h) => h.id));
  expect(ids.has(a.id)).toBe(true); // köhnə nəticə yenidən nömrələndi
  expect(ids.has(b.id)).toBe(false); // gizli qalır
  expect(ids.has(c.id)).toBe(false); // əl ilə yazılmış ev bu binadadır
  expect(r.houses.filter((h) => h.street === st.name).map((h) => h.number)).not.toContain('777');
  // Kiçik tikiliyə köhnə nömrə verilmişdi → gizlədilir
  expect(mockWrites.hidden.some((f) => f.osmId.$in.includes(`auto:${smallNow.id}`))).toBe(true);
  // Köhnə qeyd başqa id ilə (bina bu dəfə yazılmadı) — eyni nömrə təkrar olmasın deyə gizlədilir
  mockExisting.push({ _id: 'stale', osmId: 'auto:w-kohne-1', source: 'auto', edited: true, estimated: false, active: true, street: st.name, houseNumber: a.number, location: { coordinates: [a.lng + 0.00001, a.lat] } });
  mockWrites.hidden.length = 0;
  await numberVillage({ village: 'Yuxarı Tala', city: 'Zaqatala', apply: true });
  expect(mockWrites.hidden.some((f) => f.osmId.$in.includes('auto:w-kohne-1'))).toBe(true);
  expect(mockWrites.hidden.some((f) => f.osmId.$in.includes(`auto:${a.id}`))).toBe(false);
  const w = mockWrites.houses.find((op) => op.updateOne.filter.osmId === `auto:${a.id}`).updateOne.update.$set;
  expect(w.numberedBy).toBe('village');
  mockExisting = [];
}, 180000);
