/**
 * Admin paneli — "Küçəni nömrələ": admin küçənin adını (və lazım olsa kənd / şəhər / rayonu) yazır, sistem həmin
 * küçənin xəttini (StreetLine, OSM) tapır, küçə boyunca olan BÜTÜN evləri seçir və onları küçənin bir başından o biri
 * başına nömrələyir (bir tərəf tək 1, 3, 5…, o biri cüt 2, 4, 6… və ya ardıcıl 1, 2, 3…).
 *
 * Niyə lazımdır: avtomatik idxal (scripts/import-houses-auto.js) hər evə ən yaxın yolu götürürdü. Ən yaxın yol
 * adsız olanda (həyətə gedən cığır, servis yolu) ev küçəsiz qalır və "Zilban kəndi, ev 17" yazılırdı — halbuki
 * qonşu ev düzgün "Aydın Muradov küçəsi" idi. Burada adsız yollar nəzərə alınmır: ev bu küçəyə ən yaxın ADLI küçədirsə
 * (və məsafə həddi daxilindədirsə) bu küçəyə aid edilir.
 *
 * İki addım (panel):
 *   1) Önbaxış (apply: false): hansı ev hansı nömrəni alacaq — xəritədə göstərilir, heç nə yazılmır
 *   2) Təsdiq  (apply: true):  eyni hesablama bazaya yazılır
 *
 * Toxunulmayan evlər (includeManual: false olduqda): admin əl ilə yazdığı, admin düzəltdiyi və OSM-də real nömrəsi olan
 * evlər. Onların nömrələri "tutulmuş" sayılır — avtomatik nömrələmə həmin nömrəni təkrar vermir.
 */
const { KnownPlace, StreetLine } = require('../models');
const { AppError } = require('../utils/errors');
const { normalizeText, tokensOf, escapeRegex } = require('../utils/placeText');
const knownPlaces = require('./knownPlace.service');
const houseAdmin = require('./houseAdmin.service');
const osmImport = require('./osmStreetImport.service');
const localOsm = require('./localOsm.service');
const { yardSmall } = require('../utils/yardBuildings');

const DEFAULT_MAX_M = 70; // evin küçə xəttindən ən çox məsafəsi (həyətin dərinliyi daxil)
const MAX_MAX_M = 200;
const COMPETITOR_SLACK_M = 5; // başqa adlı küçə bundan çox yaxındırsa ev o küçənindir
const JOIN_M = 12; // küçə parçalarının ucları bu qədər yaxındırsa birləşdirilir
const MAX_BOX_DEG = 0.35; // ~35 km: daha uzun "küçə" — çox güman ki, eyni adlı müxtəlif küçələr
const HOUSE_LIMIT = 20000;
const PREVIEW_LIMIT = 3000;

// Küçə növü sözləri: "Aydın Muradov küç." = "Aydın Muradov küçəsi" = "A. Muradov kuc"
const TYPE_WORDS = new Set([
  'kuce', 'kucesi', 'kuc', 'k', 'prospekt', 'prospekti', 'pr', 'dongesi', 'donge', 'dalan', 'dalani', 'yolu', 'yol',
  'sosse', 'sossesi', 'meydani', 'meydan', 'bulvar', 'bulvari', 'tupik', 'ulica', 'ul', 'street', 'st', 'avenue',
  'mehellesi', 'mehelle', 'qesebesi', 'kendi', 'kend',
]);

/** Küçə adının "nüvəsi": növ sözləri atılır. ["aydin", "muradov"] */
function coreTokens(name) {
  const words = normalizeText(name).split(' ').filter(Boolean);
  const core = words.filter((w) => !TYPE_WORDS.has(w));
  return core.length ? core : words;
}

/** Axtarılan söz küçə adındakı sözə uyğundurmu ("a" ↔ "aydin" qısaltması da qəbul olunur). */
function wordMatches(want, have) {
  if (want === have) return true;
  if (want.length <= 2) return have.startsWith(want); // "A." → "Aydın"
  return have.startsWith(want) || want.startsWith(have);
}

function nameMatches(queryCore, lineName) {
  const have = coreTokens(lineName);
  return queryCore.every((w) => have.some((h) => wordMatches(w, h)));
}

function areaMatches(area, line) {
  if (!area) return true;
  const want = coreTokens(area);
  const hay = normalizeText(`${line.address || ''} ${line.name || ''}`).split(' ');
  return want.every((w) => hay.some((h) => h.startsWith(w)));
}

const AZ_CLASS = { a: 'aAəƏ', e: 'eEəƏ', i: 'iIıİ', o: 'oOöÖ', u: 'uUüÜ', s: 'sSşŞ', c: 'cCçÇ', g: 'gGğĞ' };
/** Normallaşdırılmış söz → Azərbaycan hərflərinə həssas olmayan regex ("aydin" → "[aAəƏ]yd[iIıİ]n"). */
function azRegex(word) {
  return [...word].map((ch) => (AZ_CLASS[ch] ? `[${AZ_CLASS[ch]}]` : escapeRegex(ch))).join('');
}

const groupKey = (l) => `${normalizeText(l.name)}|${normalizeText(l.address || '')}`;

/**
 * Küçə tapılmayanda: bazadakı OXŞAR küçə adları (OSM xətləri + evlərdə yazılmış adlar) — admin birini seçir.
 * Ən azı bir söz uyğun gəlməlidir ("Muradov" → "A.Muradov küç.", "Aydın Muradov ev").
 */
async function suggestStreets(street, area) {
  const core = coreTokens(street).filter((w) => w.length >= 3);
  if (!core.length) return [];
  const settlements = await settlementsNamed(area);
  const ors = core.map((w) => azRegex(w.slice(0, 4)));
  const re = { $regex: ors.join('|'), $options: 'i' };
  const [lines, houses] = await Promise.all([
    StreetLine.find({ name: re }).select('name address geometry').limit(3000).lean().catch(() => []),
    KnownPlace.find({ active: true, kind: { $in: ['address', 'poi'] }, $or: [{ street: re }, { name: re }] })
      .select('street name address location')
      .limit(20000)
      .lean()
      .catch(() => []),
  ]);
  const score = (name) => {
    const have = coreTokens(name);
    return core.filter((w) => have.some((h) => wordMatches(w.slice(0, Math.max(3, w.length - 2)), h))).length;
  };
  const best = new Map();
  const add = (name, address, coords, kind) => {
    const sc = score(name);
    if (!sc) return;
    if (area && !inArea(area, settlements, { name, address }, coords)) return;
    const k = normalizeText(name);
    const cur = best.get(k) || { name, address: address || '', houses: 0, osm: false, score: sc, lat: coords[0][1], lng: coords[0][0] };
    if (kind === 'osm') cur.osm = true;
    else cur.houses += 1;
    best.set(k, cur);
  };
  lines.forEach((l) => add(l.name, l.address, l.geometry.coordinates, 'osm'));
  houses.forEach((h) => {
    const st = streetOf(h);
    if (st && h.location) add(st, h.address, [h.location.coordinates], 'house');
  });
  return [...best.values()]
    .sort((a, b) => b.score - a.score || b.houses - a.houses)
    .slice(0, 12)
    .map(({ score: _s, ...rest }) => rest);
}

/** Admin xəritədə küçəni özü çəkib: [[lng, lat], ...] (2–300 nöqtə). Yanlışdırsa null. */
function drawnLine(line) {
  if (!Array.isArray(line) || line.length < 2 || line.length > 300) return null;
  const pts = line.map((p) => (Array.isArray(p) ? [Number(p[0]), Number(p[1])] : [Number(p && p.lng), Number(p && p.lat)]));
  const ok = pts.every(([lng, lat]) => Number.isFinite(lng) && Number.isFinite(lat) && lng >= 44 && lng <= 51 && lat >= 38 && lat <= 42.5);
  return ok ? pts : null;
}

/** Ada (və bölgəyə) uyğun küçələr, ad + ünvan üzrə qruplaşdırılmış. */
// Bölgə adı ünvan mətnində yoxdursa (OSM-də küçənin ünvanı "Zaqatala", admin "Zilban" yazıb) — yaxınlıq ilə
const AREA_NEAR_M = { village: 4000, district: 4000, city: 15000 };
const HOUSE_CLUSTER_M = 800; // eyni adlı küçənin evləri bu məsafədə birləşir (başqa kənddəki eyni ad ayrı qalır)
const CENTERLINE_STEP_M = 25;

const metersBetween = ([lng1, lat1], [lng2, lat2]) => {
  const kx = 111320 * Math.cos((((lat1 + lat2) / 2) * Math.PI) / 180);
  return Math.hypot((lng1 - lng2) * kx, (lat1 - lat2) * 110540);
};

/** Evin küçəsi: "street" sahəsi, yoxdursa adın sonundakı nömrə atılmış hissəsi ("Aydın Muradov küçəsi 5" → küçə). */
function streetOf(h) {
  if (h.street) return h.street;
  const tail = String(h.name || '').split(', ').pop().trim();
  const m = /^(.*\S)\s+(?:ev\s+)?\d+[A-Za-zƏəÇçŞşÖöÜüĞğİı]?(?:[/-]\d+[A-Za-z]?)?$/i.exec(tail);
  return m ? m[1].trim() : '';
}

/** Admin-in yazdığı bölgə adına uyğun yaşayış məntəqələri (kənd / qəsəbə / şəhər) — nöqtələri ilə. */
async function settlementsNamed(area) {
  if (!area) return [];
  const core = coreTokens(area);
  if (!core.length) return [];
  const longest = [...core].sort((x, y) => y.length - x.length)[0];
  const rows = await KnownPlace.find({
    active: true,
    kind: { $in: ['village', 'district', 'city'] },
    name: { $regex: azRegex(longest.slice(0, 5)), $options: 'i' },
  })
    .select('name kind location')
    .limit(50)
    .lean()
    .catch(() => []);
  return rows.filter((r) => r.location && nameMatches(core, r.name));
}

/** Xətt / nöqtələr bölgəyə aiddirmi: ünvan mətnində bölgə adı var və ya bölgənin mərkəzinə yaxındır. */
function inArea(area, settlements, textItem, coords) {
  if (!area) return true;
  if (areaMatches(area, textItem)) return true;
  return settlements.some((st) => {
    const max = AREA_NEAR_M[st.kind] || 4000;
    return coords.some((c) => metersBetween(c, st.location.coordinates) <= max);
  });
}

/**
 * Küçə OSM-də YOXDURSA (kəndlərdə çox vaxt belədir — küçəni admin evləri əlavə edəndə özü yazıb): küçənin xətti
 * həmin adla yazılmış evlərdən qurulur. Evlər küçə boyu sıralanır, hər 25 m-də iki tərəfin ortası götürülür →
 * küçənin təxmini orta xətti. Sonrakı hesablama (yaxındakı bütün evlər, tək / cüt) eyni qalır.
 */
async function groupsFromHouses(core, area, settlements) {
  const longest = [...core].sort((x, y) => y.length - x.length)[0];
  const re = { $regex: azRegex(longest.slice(0, 5)), $options: 'i' };
  // Küçə adı "street" sahəsində, köhnə OSM evlərində isə yalnız adda ola bilər ("Aydın Muradov küçəsi 5")
  const rows = await KnownPlace.find({ active: true, kind: { $in: ['address', 'poi'] }, $or: [{ street: re }, { name: re }] })
    .select('street name address location')
    .limit(20000)
    .lean();
  const list = rows
    .map((h) => ({ ...h, street: streetOf(h) }))
    .filter(
      (h) => h.location && Array.isArray(h.location.coordinates) && h.street && nameMatches(core, h.street) &&
        inArea(area, settlements, { name: h.street, address: h.address }, [h.location.coordinates])
    );
  if (list.length < 2) return [];

  // Yaxın evlər bir küçəyə birləşir (başqa kənddə eyni adlı küçə ayrı qrup olur)
  const clusters = [];
  const seen = new Set();
  list.forEach((h, i) => {
    if (seen.has(i)) return;
    const cluster = [];
    const stack = [i];
    seen.add(i);
    while (stack.length) {
      const j = stack.pop();
      cluster.push(list[j]);
      list.forEach((o, k) => {
        if (!seen.has(k) && metersBetween(list[j].location.coordinates, o.location.coordinates) <= HOUSE_CLUSTER_M) {
          seen.add(k);
          stack.push(k);
        }
      });
    }
    if (cluster.length >= 2) clusters.push(cluster);
  });

  return clusters.map((cl) => {
    const pts = cl.map((h) => h.location.coordinates);
    const lat0 = pts.reduce((sum, c) => sum + c[1], 0) / pts.length;
    const lng0 = pts.reduce((sum, c) => sum + c[0], 0) / pts.length;
    const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
    const ky = 110540;
    const xy = pts.map(([lng, lat]) => [(lng - lng0) * kx, (lat - lat0) * ky]);
    // Əsas ox (PCA): küçənin ümumi istiqaməti
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    xy.forEach(([x, y]) => {
      sxx += x * x;
      syy += y * y;
      sxy += x * y;
    });
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    const ux = Math.cos(ang);
    const uy = Math.sin(ang);
    const proj = xy.map(([x, y]) => ({ t: x * ux + y * uy, x, y })).sort((p, q) => p.t - q.t);
    // Hər 25 m-lik hissədə nöqtələrin ortası (iki tərəfin ortası ≈ küçənin özü)
    const buckets = new Map();
    proj.forEach((p) => {
      const k = Math.floor((p.t - proj[0].t) / CENTERLINE_STEP_M);
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(p);
    });
    let line = [...buckets.keys()]
      .sort((p, q) => p - q)
      .map((k) => {
        const b = buckets.get(k);
        return [b.reduce((sum, p) => sum + p.x, 0) / b.length, b.reduce((sum, p) => sum + p.y, 0) / b.length];
      });
    // Xətt uclardan bir az uzadılır: kənardakı evlər də "ucda" yox, küçənin yanında sayılsın
    const ext = 30;
    if (line.length === 1) line = [[line[0][0] - ux * ext, line[0][1] - uy * ext], [line[0][0] + ux * ext, line[0][1] + uy * ext]];
    else {
      const [a, b] = [line[0], line[1]];
      const [c, d] = [line[line.length - 2], line[line.length - 1]];
      const la = Math.hypot(a[0] - b[0], a[1] - b[1]) || 1;
      const ld = Math.hypot(d[0] - c[0], d[1] - c[1]) || 1;
      line = [[a[0] + ((a[0] - b[0]) / la) * ext, a[1] + ((a[1] - b[1]) / la) * ext], ...line, [d[0] + ((d[0] - c[0]) / ld) * ext, d[1] + ((d[1] - c[1]) / ld) * ext]];
    }
    const coords = line.map(([x, y]) => [+(x / kx + lng0).toFixed(7), +(y / ky + lat0).toFixed(7)]);
    // Ən çox yazılan forma ("Aydın Muradov küçəsi" / "A. Muradov küç.")
    const counts = new Map();
    cl.forEach((h) => counts.set(h.street, (counts.get(h.street) || 0) + 1));
    const name = [...counts.entries()].sort((p, q) => q[1] - p[1])[0][0];
    const addr = (cl.find((h) => h.address) || {}).address || '';
    const first = [...pts].sort((p, q) => p[0] - q[0] || p[1] - q[1])[0];
    return {
      key: `h:${normalizeText(name)}|${first[1].toFixed(3)},${first[0].toFixed(3)}`,
      name,
      address: addr,
      fromHouses: true,
      lines: [{ name, address: addr, geometry: { type: 'LineString', coordinates: coords } }],
    };
  });
}

/** Ada (və bölgəyə) uyğun küçələr, ad + ünvan üzrə qruplaşdırılmış. */
async function findStreetGroups(street, area) {
  const core = coreTokens(street);
  if (!core.length || !core.some((w) => w.length >= 2)) {
    throw new AppError('VALIDATION_ERROR', 'Küçənin adını yazın (məs. Aydın Muradov küçəsi)', 400);
  }
  const settlements = await settlementsNamed(area);
  // Ən uzun söz ilə ilkin süzgəc. Azərbaycan hərfləri fərqli yazıla bilər ("Aydin" ↔ "Aydın", "Seki" ↔ "Şəki"):
  // regex hər hərf üçün hər iki variantı qəbul edir, dəqiq uyğunluq sonra normallaşdırılmış adla yoxlanılır.
  const longest = [...core].sort((a, b) => b.length - a.length)[0];
  const rows = await StreetLine.find({ name: { $regex: azRegex(longest.slice(0, 5)), $options: 'i' } })
    .select('name address geometry')
    .limit(5000)
    .lean()
    .catch(() => []);
  const list = rows.filter((l) => nameMatches(core, l.name) && inArea(area, settlements, l, l.geometry.coordinates));
  const groups = new Map();
  list.forEach((l) => {
    const k = groupKey(l);
    if (!groups.has(k)) groups.set(k, { key: k, name: l.name, address: l.address || '', lines: [] });
    groups.get(k).lines.push(l);
  });
  if (groups.size) return [...groups.values()];
  // OSM-də yoxdur: küçə həmin adla yazılmış evlərdən qurulur
  return groupsFromHouses(core, area, settlements);
}

// ------------------------------------------------------------------ həndəsə (lokal düz proyeksiya, metr)

function projector(lat0, lng0) {
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110540;
  return {
    xy: ([lng, lat]) => [(lng - lng0) * kx, (lat - lat0) * ky],
  };
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Parçaları uc-uca birləşdirir: küçə OSM-də bir neçə hissədir və hissələrin istiqaməti təsadüfidir. */
function mergeChains(polys) {
  const chains = polys.filter((p) => p.length >= 2).map((p) => [...p]);
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < chains.length; i++) {
      for (let j = i + 1; j < chains.length; j++) {
        const a = chains[i];
        const b = chains[j];
        let joined = null;
        if (dist(a[a.length - 1], b[0]) <= JOIN_M) joined = [...a, ...b.slice(1)];
        else if (dist(a[a.length - 1], b[b.length - 1]) <= JOIN_M) joined = [...a, ...[...b].reverse().slice(1)];
        else if (dist(a[0], b[b.length - 1]) <= JOIN_M) joined = [...b, ...a.slice(1)];
        else if (dist(a[0], b[0]) <= JOIN_M) joined = [...[...b].reverse(), ...a.slice(1)];
        if (joined) {
          chains[i] = joined;
          chains.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
  }
  return chains;
}

const chainLength = (c) => c.reduce((s, p, i) => (i ? s + dist(c[i - 1], p) : 0), 0);

/**
 * Zəncirləri bir xətt kimi sıralayır: başlanğıc nöqtəsinə (kənd mərkəzi) ən yaxın ucdan başlayır, sonra hər dəfə
 * cari sona ən yaxın zəncir. Nəticə: [{pts, offset}] — offset: əvvəlki zəncirlərin ümumi uzunluğu.
 */
function orderChains(chains, startXY) {
  const left = chains.map((c) => c);
  const out = [];
  let cursor = startXY;
  let offset = 0;
  while (left.length) {
    let best = null;
    left.forEach((c, i) => {
      const d0 = dist(cursor, c[0]);
      const d1 = dist(cursor, c[c.length - 1]);
      const d = Math.min(d0, d1);
      if (!best || d < best.d) best = { i, d, flip: d1 < d0 };
    });
    const c = left.splice(best.i, 1)[0];
    const pts = best.flip ? [...c].reverse() : c;
    out.push({ pts, offset });
    offset += chainLength(pts);
    cursor = pts[pts.length - 1];
  }
  return { chains: out, total: offset };
}

/** Nöqtənin xəttə ən yaxın yeri: məsafə, xətt boyu mövqe, tərəf (L / R). */
function projectOnChains(p, ordered) {
  let best = null;
  ordered.forEach(({ pts, offset }) => {
    let along = offset;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const vx = b[0] - a[0];
      const vy = b[1] - a[1];
      const len2 = vx * vx + vy * vy;
      const len = Math.sqrt(len2);
      let t = len2 ? ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const q = [a[0] + t * vx, a[1] + t * vy];
      const d = dist(p, q);
      if (!best || d < best.d) {
        const cross = vx * (p[1] - a[1]) - vy * (p[0] - a[0]);
        best = { d, along: along + t * len, side: cross > 0 ? 'L' : 'R' };
      }
      along += len;
    }
  });
  return best;
}

/** Ən yaxın başqa adlı küçə xəttinə məsafə (metr). */
function nearestOther(p, others) {
  let best = Infinity;
  others.forEach((pts) => {
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const vx = b[0] - a[0];
      const vy = b[1] - a[1];
      const len2 = vx * vx + vy * vy;
      let t = len2 ? ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(p[0] - (a[0] + t * vx), p[1] - (a[1] + t * vy));
      if (d < best) best = d;
    }
  });
  return best;
}

const houseNumberOf = (p) => String(p.houseNumber || '').trim();
const baseNumber = (n) => {
  const m = /^(\d+)/.exec(String(n || ''));
  return m ? Number(m[1]) : null;
};

/**
 * Bu ev avtomatik nömrələnə bilərmi (includeManual: false olanda): bütün AVTOMATİK evlər — əvvəlki toplu
 * nömrələmə, "Küçə" və "Bütün kənd" alətlərinin nəticəsi daxil. Toxunulmaz: admin-in əl ilə əlavə etdiyi evlər
 * və OSM-də real nömrəsi olan binalar.
 */
function isAutoEditable(p) {
  return p.source === 'auto';
}

const bareOsmId = (h) => h.bOsm || String(h.osmId || '').replace(/^(auto|osm):/, '');

function cleanOptions(body) {
  const street = String(body.street || '').trim().replace(/\s+/g, ' ');
  if (!street) throw new AppError('VALIDATION_ERROR', 'Küçənin adını yazın', 400);
  const area = String(body.area || '').trim().replace(/\s+/g, ' ');
  const maxDistanceM = Math.min(MAX_MAX_M, Math.max(15, Number(body.maxDistanceM) || DEFAULT_MAX_M));
  const scheme = body.scheme === 'sequential' ? 'sequential' : 'odd-even';
  const start = Math.max(1, Math.min(9999, Math.floor(Number(body.start) || 1)));
  return {
    street,
    area,
    key: body.key ? String(body.key) : null,
    maxDistanceM,
    scheme,
    start,
    reverse: !!body.reverse,
    swapSides: !!body.swapSides,
    includeManual: !!body.includeManual,
    // Admin önbaxışda işarəni götürdüyü evlər: nömrələnmir, bazaya yazılmır (qalanlar ardıcıl nömrələnir)
    exclude: new Set((Array.isArray(body.excludeIds) ? body.excludeIds : []).slice(0, 20000).map(String)),
    // Kiçik tikili sayılıb, amma admin "bu evdir" dedi
    include: new Set((Array.isArray(body.includeIds) ? body.includeIds : []).slice(0, 20000).map(String)),
    // Ünvan: admin yazıbsa (şəhər → kənd) o, yoxsa küçənin yerinə görə avtomatik
    city: String(body.city || '').trim().replace(/\s+/g, ' ').slice(0, 100),
    village: String(body.village || '').trim().replace(/\s+/g, ' ').slice(0, 100),
    // Küçə boyu bazada olmayan binalar da (yerli xəritə faylları: OSM + Microsoft) götürülür
    fill: body.fill !== false,
    skipSmall: body.skipSmall !== false,
    smallMaxM2: Math.min(300, Math.max(10, Number(body.smallMaxM2) || 60)),
    apply: body.apply === true,
  };
}

/**
 * Önbaxış və ya tətbiq. Cavab:
 *  - needChoice: true, candidates[] — eyni adlı bir neçə küçə (müxtəlif kəndlərdə): admin birini seçir (key)
 *  - street, line (xəritə üçün), houses[] {id, lat, lng, oldStreet, oldNumber, newNumber, side, distanceM, changed},
 *    kept[] (toxunulmayan evlər), counts, applied
 */
async function renumberStreet(body) {
  const o = cleanOptions(body || {});
  // Admin küçəni xəritədə özü çəkibsə — OSM / evlərdəki ad lazım deyil, xətt birbaşa istifadə olunur
  const drawn = drawnLine(body && body.line);
  // OSM-dən canlı yükləmə üçün ümumi vaxt (Heroku sorğunu 30 san-də kəsir)
  const deadline = Date.now() + osmImport.TOTAL_BUDGET_MS;
  let osmNote = null;
  let groups = drawn
    ? [{ key: 'drawn', name: o.street, address: o.area, drawn: true, lines: [{ name: o.street, address: o.area, geometry: { type: 'LineString', coordinates: drawn } }] }]
    : await findStreetGroups(o.street, o.area);
  if (!groups.length && !drawn) {
    // Bazada yoxdur: küçə (və kənd) OpenStreetMap-dən canlı yüklənir, sonra yenidən axtarılır
    let imp;
    try {
      imp = await osmImport.importStreetFromOsm({
        streetCore: coreTokens(o.street),
        areaCore: o.area ? coreTokens(o.area) : [],
        nameMatches,
        deadline,
      });
    } catch (e) {
      // OSM serveri cavab vermədi: admin yenə də oxşar adları görür və ya küçəni çəkə bilir
      return {
        needChoice: false,
        notFound: true,
        message: `${e.message || 'OpenStreetMap serveri cavab vermədi'}. Küçəni xəritədə özünüz də çəkə bilərsiniz.`,
        suggestions: await suggestStreets(o.street, o.area).catch(() => []),
      };
    }
    if (imp.placeNotFound) {
      return {
        needChoice: false,
        notFound: true,
        message: `"${o.area}" adlı kənd / şəhər OpenStreetMap-də tapılmadı. Adı yoxlayın (məs. Zilban, Zaqatala) və ya bölgə sahəsini boş buraxın.`,
        suggestions: [],
      };
    }
    if (imp.ways) {
      osmNote = `OpenStreetMap-dən yükləndi${imp.source === 'local' ? ' (serverdəki rayon faylı)' : ''}: ${imp.ways} küçə parçası`;
      groups = await findStreetGroups(o.street, o.area);
    }
  }
  if (!groups.length) {
    // Xəta yox, cavab: oxşar adlar + "xəritədə çəkin" təklifi (panel göstərir)
    return {
      needChoice: false,
      notFound: true,
      message:
        'Bu adda küçə nə bazada, nə də OpenStreetMap-də tapılmadı. Aşağıdakı oxşar adlardan birini seçin və ya küçəni xəritədə çəkin ' +
        '(OSM-də kənd küçələrinin çoxunun adı yoxdur).',
      suggestions: await suggestStreets(o.street, o.area).catch(() => []),
    };
  }
  let group = o.key ? groups.find((g) => g.key === o.key) : null;
  if (!group) {
    if (groups.length > 1) {
      return {
        needChoice: true,
        candidates: groups.map((g) => {
          const pts = g.lines.flatMap((l) => l.geometry.coordinates);
          const mid = pts[Math.floor(pts.length / 2)];
          return { key: g.key, name: g.name, address: g.address, parts: g.lines.length, lat: mid[1], lng: mid[0] };
        }),
      };
    }
    group = groups[0];
  }

  // ---- Sahə: küçə xəttinin çərçivəsi + məsafə həddi
  const all = group.lines.flatMap((l) => l.geometry.coordinates);
  let minLng = Infinity;
  let minLat = Infinity;
  let maxLng = -Infinity;
  let maxLat = -Infinity;
  all.forEach(([lng, lat]) => {
    minLng = Math.min(minLng, lng);
    maxLng = Math.max(maxLng, lng);
    minLat = Math.min(minLat, lat);
    maxLat = Math.max(maxLat, lat);
  });
  if (maxLng - minLng > MAX_BOX_DEG || maxLat - minLat > MAX_BOX_DEG) {
    throw new AppError('AREA_TOO_LARGE', 'Bu adda küçə çox geniş ərazidədir — kənd / şəhər adını da yazın', 400);
  }
  const padLat = o.maxDistanceM / 110540;
  const padLng = o.maxDistanceM / (111320 * Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180));
  const box = {
    type: 'Polygon',
    coordinates: [[
      [minLng - padLng, minLat - padLat],
      [maxLng + padLng, minLat - padLat],
      [maxLng + padLng, maxLat + padLat],
      [minLng - padLng, maxLat + padLat],
      [minLng - padLng, minLat - padLat],
    ]],
  };
  const lat0 = (minLat + maxLat) / 2;
  const lng0 = (minLng + maxLng) / 2;
  const P = projector(lat0, lng0);

  const loadHouses = () =>
    KnownPlace.find({ active: true, kind: 'address', location: { $geoWithin: { $geometry: box } } })
      .select('name address street houseNumber location source estimated edited kind tokens')
      .limit(HOUSE_LIMIT)
      .lean();
  let [houses, otherLines, area] = await Promise.all([
    loadHouses(),
    StreetLine.find({ geometry: { $geoIntersects: { $geometry: box } } })
      .select('name address geometry')
      .limit(5000)
      .lean(),
    // Kənd / şəhər: admin bölgə yazıbsa və kənd adıdırsa o, yoxsa küçənin ortasına görə
    houseAdmin.areaAt({ lat: lat0, lng: lng0 }).catch(() => ({ village: '', city: '' })),
  ]);
  // Yerli xəritə faylları bu ərazini əhatə edirsə binalar aşağıda (fill) götürülür — bazaya əvvəlcədən yazılmır
  const localIdx = o.fill ? await localOsm.loadIndex().catch(() => []) : [];
  const localHit = localIdx.some((r) => r.bbox && !(r.bbox[2] < minLng || r.bbox[0] > maxLng || r.bbox[3] < minLat || r.bbox[1] > maxLat));
  if (!houses.length && !localHit) {
    // Küçənin yanında ev yoxdur (baza boşdur): binalar OpenStreetMap-dən yüklənir
    let n = 0;
    try {
      n = await osmImport.importBuildingsAlong({
        lines: group.lines.map((l) => l.geometry.coordinates),
        radiusM: o.maxDistanceM,
        streetName: group.name,
        address: [group.address, o.area].filter(Boolean)[0] || '',
        deadline: Math.max(deadline, Date.now() + 6000),
      });
    } catch (e) {
      osmNote = `Binalar OpenStreetMap-dən yüklənmədi: ${e.message}`;
    }
    if (n) {
      osmNote = `${osmNote ? `${osmNote}, ` : 'OpenStreetMap-dən yükləndi: '}${n} bina`;
      houses = await loadHouses();
    }
  }
  if (houses.length >= HOUSE_LIMIT) {
    throw new AppError('AREA_TOO_LARGE', 'Ərazidə çox ev var — kənd / şəhər adını da yazın', 400);
  }

  // ---- Küçə xətti: parçalar birləşdirilir və kənd mərkəzinə yaxın ucdan başlayır
  const settlement = await KnownPlace.findOne({
    active: true,
    kind: { $in: ['village', 'district', 'city'] },
    location: { $near: { $geometry: { type: 'Point', coordinates: [lng0, lat0] }, $maxDistance: 25000 } },
  })
    .select('location')
    .lean()
    .catch(() => null);
  // Çəkilmiş küçədə nömrələr admin-in İLK klik etdiyi ucdan başlayır
  const startXY = group.drawn
    ? P.xy(group.lines[0].geometry.coordinates[0])
    : settlement
      ? P.xy(settlement.location.coordinates)
      : P.xy([minLng, minLat]);
  const chains = mergeChains(group.lines.map((l) => l.geometry.coordinates.map(P.xy)));
  let { chains: ordered, total } = orderChains(chains, startXY);
  if (o.reverse) {
    // Əks istiqamət: nömrələr küçənin o biri başından başlayır
    ordered = orderChains(
      chains,
      ordered.length ? ordered[ordered.length - 1].pts[ordered[ordered.length - 1].pts.length - 1] : startXY
    ).chains;
  }
  const streetName = group.name;
  const wantStreet = normalizeText(streetName);
  const wantCore = coreTokens(streetName);
  // Rəqib küçələr: başqa ADLI küçələr (eyni küçənin əvvəl çəkilmiş / OSM xətti rəqib deyil)
  const others = otherLines
    .filter((l) => groupKey(l) !== group.key && normalizeText(l.name) !== wantStreet)
    .map((l) => l.geometry.coordinates.map(P.xy));

  // ---- Yerli xəritə binaları: bazada OLMAYAN binalar da nömrələnir (önbaxışda virtual, tətbiqdə yazılır).
  //      Həyətdəki kiçik tikililər (köşk, kamelya…) ayrılır. Gizlədilmiş binalar geri gəlmir.
  const smallIds = new Set();
  if (o.fill && localHit) {
    let data = null;
    try {
      data = await localOsm.areaData([minLng - padLng, minLat - padLat, maxLng + padLng, maxLat + padLat]);
    } catch (_) {
      data = null;
    }
    const all = ((data && data.buildings) || []).map((b) => ({ ...b, xy: P.xy(b.center) }));
    if (o.skipSmall) yardSmall(all, { maxM2: o.smallMaxM2 }).forEach((b) => smallIds.add(String(b.osmId)));
    const near = all.filter((b) => {
      const pr = projectOnChains(b.xy, ordered);
      return pr && pr.d <= o.maxDistanceM;
    });
    const have = new Set(houses.map((h) => h.osmId).filter(Boolean));
    const ask = near.flatMap((b) => [`auto:${b.osmId}`, `osm:${b.osmId}`]).filter((id) => !have.has(id));
    for (let i = 0; i < ask.length; i += 5000) {
      // Gizli (active: false) qeydlər də sayılır — admin "ev deyil" deyibsə bina yenidən gəlmir
      // eslint-disable-next-line no-await-in-loop
      const rows = await KnownPlace.find({ osmId: { $in: ask.slice(i, i + 5000) } }).select('osmId').lean().catch(() => []);
      (rows || []).forEach((r) => have.add(r.osmId));
    }
    near.forEach((b) => {
      if (have.has(`auto:${b.osmId}`) || have.has(`osm:${b.osmId}`)) return;
      const real = b.number && String(b.number).trim();
      houses.push({
        _id: null,
        fresh: true,
        bOsm: String(b.osmId),
        osmId: real ? `osm:${b.osmId}` : `auto:${b.osmId}`,
        source: real ? 'osm' : 'auto',
        estimated: !real,
        street: real ? b.street || '' : '',
        houseNumber: real || '',
        location: { type: 'Point', coordinates: b.center },
      });
    });
  }

  // ---- Evlərin seçimi
  const take = [];
  const kept = [];
  const excluded = [];
  const small = [];
  const reserved = new Set();
  houses.forEach((h) => {
    if (!h.location || !Array.isArray(h.location.coordinates)) return;
    const xy = P.xy(h.location.coordinates);
    const pr = projectOnChains(xy, ordered);
    if (!pr || pr.d > o.maxDistanceM) return;
    // Başqa ADLI küçə daha yaxındırsa — ev o küçənindir (adsız yollar nəzərə alınmır: əsas səhvin səbəbi bu idi)
    if (nearestOther(xy, others) + COMPETITOR_SLACK_M < pr.d) return;
    const row = {
      id: h._id ? String(h._id) : `b:${h.bOsm}`,
      lng: h.location.coordinates[0],
      lat: h.location.coordinates[1],
      oldStreet: h.street || '',
      oldNumber: houseNumberOf(h),
      source: h.source,
      along: pr.along,
      side: o.swapSides ? (pr.side === 'L' ? 'R' : 'L') : pr.side,
      distanceM: Math.round(pr.d),
      doc: h,
    };
    if (h.source === 'auto' && smallIds.has(bareOsmId(h)) && !o.include.has(row.id) && !o.exclude.has(row.id)) {
      // Həyətdəki kiçik tikili: nömrələnmir (əvvəl nömrə verilibsə tətbiqdə gizlədilir)
      small.push(row);
      return;
    }
    if (o.exclude.has(row.id)) {
      // İşarəsi götürülüb: toxunulmur, nömrə tutmur
      excluded.push(row);
      return;
    }
    if (o.includeManual || isAutoEditable(h)) {
      take.push(row);
    } else {
      kept.push(row);
      // Bu küçədə əl ilə verilmiş nömrə: avtomatik nömrələmə onu təkrar verməsin
      const sameStreet = normalizeText(h.street || '') === wantStreet || nameMatches(wantCore, h.street || '');
      const n = baseNumber(row.oldNumber);
      if (sameStreet && n != null) reserved.add(n);
    }
  });

  // ---- Nömrələmə: küçə boyu
  take.sort((a, b) => a.along - b.along);
  const nextFree = (n, step) => {
    let v = n;
    while (reserved.has(v)) v += step;
    return v;
  };
  if (o.scheme === 'sequential') {
    let n = o.start;
    take.forEach((r) => {
      n = nextFree(n, 1);
      r.newNumber = String(n);
      n += 1;
    });
  } else {
    // Bir tərəf tək, o biri cüt. start tək / cüt olmasından asılı olmayaraq: sol 1,3,5…, sağ 2,4,6…
    let odd = o.start % 2 === 1 ? o.start : o.start + 1;
    let even = o.start % 2 === 0 ? o.start : o.start + 1;
    take.forEach((r) => {
      if (r.side === 'L') {
        odd = nextFree(odd, 2);
        r.newNumber = String(odd);
        odd += 2;
      } else {
        even = nextFree(even, 2);
        r.newNumber = String(even);
        even += 2;
      }
    });
  }

  const changedRows = take.filter((r) => r.newNumber !== r.oldNumber || normalizeText(r.oldStreet) !== wantStreet);
  const result = {
    needChoice: false,
    // fromHouses: küçə OSM-də yoxdur, xətti bu adla yazılmış evlərdən qurulub (panel xəbərdarlıq göstərir)
    street: { key: group.key, name: streetName, address: group.address, lengthM: Math.round(total), fromHouses: !!group.fromHouses, drawn: !!group.drawn },
    line: group.lines.map((l) => l.geometry.coordinates),
    counts: {
      total: take.length,
      changed: changedRows.length,
      kept: kept.length,
      excluded: excluded.length,
      small: small.length,
      fresh: take.filter((r) => r.doc.fresh).length,
      wrongStreetFixed: take.filter((r) => normalizeText(r.oldStreet) !== wantStreet).length,
    },
    houses: take.slice(0, PREVIEW_LIMIT).map((r) => ({
      id: r.id,
      lat: r.lat,
      lng: r.lng,
      oldStreet: r.oldStreet,
      oldNumber: r.oldNumber,
      newNumber: r.newNumber,
      side: r.side,
      distanceM: r.distanceM,
      along: Math.round(r.along),
      changed: r.newNumber !== r.oldNumber || normalizeText(r.oldStreet) !== wantStreet,
    })),
    kept: kept.slice(0, PREVIEW_LIMIT).map((r) => ({
      id: r.id,
      lat: r.lat,
      lng: r.lng,
      street: r.oldStreet,
      houseNumber: r.oldNumber,
      source: r.source,
    })),
    // Həyətdəki kiçik tikililər (xəritədə boz nöqtə, "Bu evdir" ilə qaytarılır)
    small: small.slice(0, PREVIEW_LIMIT).map((r) => ({ id: r.id, lat: r.lat, lng: r.lng, oldNumber: r.oldNumber })),
    // İşarəsi götürülmüş evlər (xəritədə boz göstərilir, yenidən işarələmək olar)
    excluded: excluded.slice(0, PREVIEW_LIMIT).map((r) => ({
      id: r.id,
      lat: r.lat,
      lng: r.lng,
      oldStreet: r.oldStreet,
      oldNumber: r.oldNumber,
      along: Math.round(r.along),
    })),
    applied: false,
    area: null,
    // Bu sorğuda OSM-dən nə yükləndi (panel göstərir)
    osmNote,
  };
  // Ünvan: admin şəhər / kənd yazıbsa — o (kənd boşdursa ev şəhərin özündədir), yoxsa küçənin yerinə görə
  const areaParts = o.city || o.village
    ? { village: o.village, city: o.city || (area && area.city) || '' }
    : { village: (area && area.village) || '', city: (area && area.city) || '' };
  result.area = { village: areaParts.village || '', city: areaParts.city || '' };
  if (!o.apply || (!take.length && !small.length)) return result;

  // ---- Bazaya yazmaq
  const areaText = houseAdmin.addressOf(areaParts, streetName);
  const now = new Date();
  const ops = take.map((r) => {
    const name = `${streetName} ${r.newNumber}`;
    if (r.doc.fresh) {
      // Bazada olmayan bina: yeni ev kimi yazılır
      return {
        updateOne: {
          filter: { osmId: `auto:${r.doc.bOsm}` },
          update: {
            $set: {
              kind: 'address',
              category: 'house',
              name: name.slice(0, 200),
              street: streetName.slice(0, 200),
              houseNumber: r.newNumber,
              address: areaText || '',
              village: areaParts.village || undefined,
              city: areaParts.city || undefined,
              tokens: tokensOf(name, areaText, streetName, r.newNumber).slice(0, 60),
              source: 'auto',
              estimated: false,
              edited: true,
              numberedBy: 'street',
              active: true,
              rank: 1,
              location: { type: 'Point', coordinates: [r.lng, r.lat] },
            },
            $setOnInsert: { osmId: `auto:${r.doc.bOsm}`, importedAt: now },
          },
          upsert: true,
        },
      };
    }
    return {
      updateOne: {
        filter: { _id: r.doc._id },
        update: {
          $set: {
            ...(r.doc.source === 'auto' ? { numberedBy: 'street' } : {}),
            street: streetName.slice(0, 200),
            houseNumber: r.newNumber,
            name: name.slice(0, 200),
            address: areaText || r.doc.address || '',
            ...(areaText ? { village: areaParts.village || undefined, city: areaParts.city || undefined } : {}),
            tokens: tokensOf(name, areaText, streetName, r.newNumber).slice(0, 60),
            // Admin önbaxışda yoxlayıb təsdiqlədi: avtomatik idxal bunu bir daha dəyişmir
            estimated: false,
            edited: r.doc.source !== 'admin' ? true : r.doc.edited,
          },
        },
      },
    };
  });
  // OSM-də real nömrəsi olan yeni binalar da bazaya düşür (toxunulmaz qalırlar)
  kept.filter((r) => r.doc.fresh && r.doc.source === 'osm').forEach((r) => {
    const name = `${r.oldStreet || streetName} ${r.oldNumber}`;
    ops.push({
      updateOne: {
        filter: { osmId: r.doc.osmId },
        update: {
          $setOnInsert: {
            osmId: r.doc.osmId,
            kind: 'address',
            category: 'house',
            name: name.slice(0, 200),
            street: (r.oldStreet || streetName).slice(0, 200),
            houseNumber: String(r.oldNumber).slice(0, 200),
            address: areaText || '',
            ...(areaText ? { village: areaParts.village || undefined, city: areaParts.city || undefined } : {}),
            tokens: tokensOf(name, areaText, r.oldStreet || streetName).slice(0, 60),
            source: 'osm',
            active: true,
            rank: 1,
            location: { type: 'Point', coordinates: [r.lng, r.lat] },
            importedAt: now,
          },
        },
        upsert: true,
      },
    });
  });
  for (let i = 0; i < ops.length; i += 1000) {
    // eslint-disable-next-line no-await-in-loop
    await KnownPlace.bulkWrite(ops.slice(i, i + 1000), { ordered: false });
  }
  // Kiçik tikililərə əvvəl verilmiş nömrələr gizlədilir
  const hide = small.filter((r) => r.doc._id).map((r) => r.doc._id);
  if (hide.length) await KnownPlace.updateMany({ _id: { $in: hide }, source: 'auto' }, { $set: { active: false, edited: true } });
  // Çəkilmiş küçə yadda qalır: sonra yanındakı küçə nömrələnəndə bu küçənin evləri ona keçmir
  if (group.drawn) {
    try {
      await StreetLine.deleteMany({
        osmId: { $regex: '^draw:' },
        name: streetName,
        geometry: { $geoIntersects: { $geometry: box } },
      });
      await StreetLine.create({
        osmId: `draw:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
        name: streetName.slice(0, 200),
        highway: 'drawn',
        address: houseAdmin.addressOf(areaParts, '') || '',
        geometry: { type: 'LineString', coordinates: group.lines[0].geometry.coordinates },
        importedAt: now,
      });
    } catch (_) {
      /* xətt yazılmasa da nömrələr yazılıb */
    }
  }
  [...take, ...small].forEach((r) => knownPlaces.forgetHouseTileAt([r.lng, r.lat]));
  knownPlaces.clearSearchCache();
  return { ...result, applied: true };
}

module.exports = { renumberStreet, findStreetGroups, suggestStreets, streetOf, coreTokens, mergeChains, orderChains, projectOnChains };
