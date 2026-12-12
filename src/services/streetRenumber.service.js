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
const { settlementName } = require('./houseAdmin.service');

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

/** Ada (və bölgəyə) uyğun küçələr, ad + ünvan üzrə qruplaşdırılmış. */
async function findStreetGroups(street, area) {
  const core = coreTokens(street);
  if (!core.length || !core.some((w) => w.length >= 2)) {
    throw new AppError('VALIDATION_ERROR', 'Küçənin adını yazın (məs. Aydın Muradov küçəsi)', 400);
  }
  // Ən uzun söz ilə ilkin süzgəc. Azərbaycan hərfləri fərqli yazıla bilər ("Aydin" ↔ "Aydın", "Seki" ↔ "Şəki"):
  // regex hər hərf üçün hər iki variantı qəbul edir, dəqiq uyğunluq sonra normallaşdırılmış adla yoxlanılır.
  const longest = [...core].sort((a, b) => b.length - a.length)[0];
  const rows = await StreetLine.find({ name: { $regex: azRegex(longest.slice(0, 5)), $options: 'i' } })
    .select('name address geometry')
    .limit(5000)
    .lean();
  const list = rows.filter((l) => nameMatches(core, l.name) && areaMatches(area, l));
  const groups = new Map();
  list.forEach((l) => {
    const k = groupKey(l);
    if (!groups.has(k)) groups.set(k, { key: k, name: l.name, address: l.address || '', lines: [] });
    groups.get(k).lines.push(l);
  });
  return [...groups.values()];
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

/** Bu ev avtomatik nömrələnə bilərmi (includeManual: false olanda): yalnız təxmini, admin toxunmamış evlər. */
function isAutoEditable(p) {
  return p.source === 'auto' && p.estimated !== false && p.edited !== true;
}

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
  const groups = await findStreetGroups(o.street, o.area);
  if (!groups.length) {
    throw new AppError(
      'STREET_NOT_FOUND',
      'Bu adda küçə xəritə bazasında tapılmadı. Adı yoxlayın və ya kənd / şəhər adını da yazın',
      404
    );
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

  const [houses, otherLines, area] = await Promise.all([
    KnownPlace.find({ active: true, kind: 'address', location: { $geoWithin: { $geometry: box } } })
      .select('name address street houseNumber location source estimated edited kind tokens')
      .limit(HOUSE_LIMIT)
      .lean(),
    StreetLine.find({ geometry: { $geoIntersects: { $geometry: box } } })
      .select('name address geometry')
      .limit(5000)
      .lean(),
    settlementName({ lat: lat0, lng: lng0 }).catch(() => []),
  ]);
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
  const startXY = settlement ? P.xy(settlement.location.coordinates) : P.xy([minLng, minLat]);
  const chains = mergeChains(group.lines.map((l) => l.geometry.coordinates.map(P.xy)));
  let { chains: ordered, total } = orderChains(chains, startXY);
  if (o.reverse) {
    // Əks istiqamət: nömrələr küçənin o biri başından başlayır
    ordered = orderChains(
      chains,
      ordered.length ? ordered[ordered.length - 1].pts[ordered[ordered.length - 1].pts.length - 1] : startXY
    ).chains;
  }
  const others = otherLines.filter((l) => groupKey(l) !== group.key).map((l) => l.geometry.coordinates.map(P.xy));
  const streetName = group.name;
  const wantStreet = normalizeText(streetName);
  const wantCore = coreTokens(streetName);

  // ---- Evlərin seçimi
  const take = [];
  const kept = [];
  const reserved = new Set();
  houses.forEach((h) => {
    if (!h.location || !Array.isArray(h.location.coordinates)) return;
    const xy = P.xy(h.location.coordinates);
    const pr = projectOnChains(xy, ordered);
    if (!pr || pr.d > o.maxDistanceM) return;
    // Başqa ADLI küçə daha yaxındırsa — ev o küçənindir (adsız yollar nəzərə alınmır: əsas səhvin səbəbi bu idi)
    if (nearestOther(xy, others) + COMPETITOR_SLACK_M < pr.d) return;
    const row = {
      id: String(h._id),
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
    street: { key: group.key, name: streetName, address: group.address, lengthM: Math.round(total) },
    line: group.lines.map((l) => l.geometry.coordinates),
    counts: {
      total: take.length,
      changed: changedRows.length,
      kept: kept.length,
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
    applied: false,
  };
  if (!o.apply || !take.length) return result;

  // ---- Bazaya yazmaq
  const areaText = (area || []).filter((a) => normalizeText(a) !== wantStreet).join(', ').slice(0, 300);
  const ops = take.map((r) => {
    const name = `${streetName} ${r.newNumber}`;
    return {
      updateOne: {
        filter: { _id: r.doc._id },
        update: {
          $set: {
            street: streetName.slice(0, 200),
            houseNumber: r.newNumber,
            name: name.slice(0, 200),
            address: areaText || r.doc.address || '',
            tokens: tokensOf(name, areaText, streetName, r.newNumber).slice(0, 60),
            // Admin önbaxışda yoxlayıb təsdiqlədi: avtomatik idxal bunu bir daha dəyişmir
            estimated: false,
            edited: r.doc.source !== 'admin' ? true : r.doc.edited,
          },
        },
      },
    };
  });
  for (let i = 0; i < ops.length; i += 1000) {
    // eslint-disable-next-line no-await-in-loop
    await KnownPlace.bulkWrite(ops.slice(i, i + 1000), { ordered: false });
  }
  take.forEach((r) => knownPlaces.forgetHouseTileAt([r.lng, r.lat]));
  knownPlaces.clearSearchCache();
  return { ...result, applied: true };
}

module.exports = { renumberStreet, findStreetGroups, coreTokens, mergeChains, orderChains, projectOnChains };
