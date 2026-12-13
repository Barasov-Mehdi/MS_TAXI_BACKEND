/**
 * Küçə və nömrə açarları (təkrar yoxlaması və kənd nömrələməsi üçün eyni qayda):
 * "Aydın Muradov küç." = "Aydın Muradov küçəsi" = "aydin muradov"; ə / ı / ş fərqi nəzərə alınmır.
 */
const { normalizeText } = require('../utils/placeText');

const STREET_WORDS = new Set(['kuc', 'kuce', 'kucesi', 'kucasi', 'dongesi', 'pr', 'prospekti', 'prospekt', 'ulica', 'ул', 'улица']);
const normStreet = (s) =>
  normalizeText(s)
    .split(' ')
    .filter((w) => w && !STREET_WORDS.has(w))
    .join(' ');
const normNum = (n) => normalizeText(n).replace(/\s+/g, '');

module.exports = { normStreet, normNum };
