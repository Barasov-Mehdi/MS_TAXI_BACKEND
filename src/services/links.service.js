/**
 * Baras-ın öz ünvanları (sayt, sosial şəbəkələr, telefon): tətbiqlərin "Bizi izləyin" bölməsi.
 * Admin panel → Ayarlar → Sistem → "Sosial şəbəkələr və sayt". Boş olanlar tətbiqdə görünmür.
 */
const { getSettings } = require('./settings.service');

const LINK_KEYS = {
  website: 'linkWebsite',
  instagram: 'linkInstagram',
  facebook: 'linkFacebook',
  tiktok: 'linkTiktok',
  youtube: 'linkYoutube',
  telegram: 'linkTelegram',
  whatsapp: 'linkWhatsapp',
};

async function publicLinks() {
  const s = await getSettings();
  const out = [];
  for (const [id, key] of Object.entries(LINK_KEYS)) {
    const url = typeof s[key] === 'string' ? s[key].trim() : '';
    if (/^https:\/\//i.test(url)) out.push({ id, url });
  }
  return out;
}

module.exports = { publicLinks, LINK_KEYS };
