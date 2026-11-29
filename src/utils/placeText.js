/**
 * Ünvan / məkan adlarının axtarış üçün sadələşdirilməsi.
 * Müştəri tətbiqindəki normalizeAz (src/api/geo.js) ilə EYNİ qaydadır: "Şəhid" → "sehid".
 */

const AZ_MAP = {
  'ə': 'e', 'Ə': 'e', 'ı': 'i', 'İ': 'i', 'I': 'i', 'ö': 'o', 'Ö': 'o',
  'ü': 'u', 'Ü': 'u', 'ş': 's', 'Ş': 's', 'ç': 'c', 'Ç': 'c', 'ğ': 'g', 'Ğ': 'g',
};

// Kiril (rus) hərfləri saxlanılır, ё → е
function normalizeText(text) {
  return String(text || '')
    .replace(/[əƏıİIöÖüÜşŞçÇğĞ]/g, (c) => AZ_MAP[c] || c)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-z0-9Ѐ-ӿ\s/.-]/g, ' ')
    .replace(/[/.-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Axtarışda mənası olmayan, çox təkrarlanan sözlər (token kimi saxlanılır, amma sorğuda tələb olunmur)
const STOP_WORDS = new Set([
  'kuc', 'kuce', 'kucesi', 'pr', 'prospekti', 'prospekt', 'dongesi', 'meydani', 'ulica', 'ул', 'улица',
]);

// Gündəlik qısaltmalar → tam forma (müştəri tətbiqindəki ABBREVIATIONS ilə uyğun)
const ABBREVIATIONS = [
  [/\bkuc\b/g, 'kucesi'],
  [/\bpr\b/g, 'prospekti'],
  [/\bpros\b/g, 'prospekti'],
  [/\bmeh\b/g, 'mehelle'],
  [/\bqes\b/g, 'qesebe'],
  [/\bxest\b/g, 'xestexana'],
  [/\bapteka\b/g, 'aptek'],
  [/\bairport\b/g, 'aeroport'],
];

function expandQuery(norm) {
  return ABBREVIATIONS.reduce((acc, [re, to]) => acc.replace(re, to), norm);
}

/** Mətndən unikal sözlər (tokenlər). */
function tokensOf(...texts) {
  const set = new Set();
  texts.forEach((t) => {
    normalizeText(t)
      .split(' ')
      .filter((w) => w.length > 0 && w.length <= 40)
      .forEach((w) => set.add(w));
  });
  return [...set];
}

/** Sorğu tokenləri: qısaltmalar açılır, mənasız sözlər atılır (hamısı atılarsa, orijinal saxlanılır). */
function queryTokens(query) {
  const all = expandQuery(normalizeText(query)).split(' ').filter(Boolean);
  const useful = all.filter((w) => !STOP_WORDS.has(w));
  return (useful.length ? useful : all).slice(0, 5);
}

const escapeRegex = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

module.exports = { normalizeText, tokensOf, queryTokens, escapeRegex };
