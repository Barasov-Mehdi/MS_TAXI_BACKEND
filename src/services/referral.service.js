/**
 * "Dostunu dəvət et".
 *
 *  - Hər sərnişinin şəxsi kodu var (ilk istəkdə yaradılır, məs. "AYSEL7K2").
 *  - Yeni sərnişin qeydiyyatdan sonra referralApplyDays gün ərzində və ilk səfərindən ƏVVƏL dostunun kodunu daxil edir.
 *  - Yeni sərnişinin ilk səfəri bitəndə HƏR İKİSİ şəxsi promo kod alır (referralRewardMinor endirim,
 *    referralRewardDays gün etibarlı, bir dəfəlik, yalnız həmin istifadəçi üçün). Mövcud promo sistemi istifadə olunur:
 *    sərnişin kodu sifarişdə "Promo kod" sahəsinə yazır.
 *  - Sui-istifadəyə qarşı: öz kodu olmaz, kod bir dəfə daxil edilir, mükafat bir dəfə verilir (atomik bayraq).
 */
const crypto = require('crypto');
const { Customer, Order, PromoCode, User } = require('../models');
const { getSettings } = require('./settings.service');
const { AppError } = require('../utils/errors');
const { OrderStatus } = require('../utils/orderStatus');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // qarışan simvollar yoxdur (0/O, 1/I)
const DONE = [OrderStatus.TRIP_COMPLETED, OrderStatus.RATING_PENDING, OrderStatus.COMPLETED];

function randomPart(n) {
  let s = '';
  for (let i = 0; i < n; i += 1) s += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
  return s;
}

/** Addan prefiks (Azərbaycan hərfləri latına), sonra təsadüfi hissə: "AYSEL" + "7K2" */
function prefixFromName(name) {
  const map = { Ə: 'E', ə: 'E', Ö: 'O', ö: 'O', Ü: 'U', ü: 'U', Ğ: 'G', ğ: 'G', Ş: 'S', ş: 'S', Ç: 'C', ç: 'C', I: 'I', ı: 'I', İ: 'I' };
  const latin = String(name || '').replace(/[ƏəÖöÜüĞğŞşÇçıİ]/g, (c) => map[c] || c).toUpperCase().replace(/[^A-Z]/g, '');
  return latin.slice(0, 6) || 'BARAS';
}

/** Sərnişinin şəxsi kodu (yoxdursa yaradılır; toqquşmada yenidən cəhd). */
async function ensureCode(customer, user) {
  if (customer.referralCode) return customer.referralCode;
  const prefix = prefixFromName((user && (user.firstName || user.username)) || '');
  for (let i = 0; i < 6; i += 1) {
    const code = `${prefix}${randomPart(i < 3 ? 3 : 5)}`;
    try {
      const r = await Customer.findOneAndUpdate(
        { _id: customer._id, referralCode: { $exists: false } },
        { $set: { referralCode: code } },
        { new: true }
      );
      if (r) return r.referralCode;
      const fresh = await Customer.findById(customer._id).select('referralCode').lean();
      if (fresh && fresh.referralCode) return fresh.referralCode;
    } catch (e) {
      if (!(e && e.code === 11000)) throw e; // eyni kod artıq var → yenidən
    }
  }
  throw new AppError('REFERRAL_CODE_FAILED', 'Kod yaradılmadı, bir az sonra yenidən cəhd edin', 500);
}

/** Profil ekranı üçün: kod, neçə dost gəlib, aktiv mükafat promo kodları, kod daxil etmək mümkündürmü. */
async function overview(customer, user) {
  const settings = await getSettings();
  if (!settings.referralEnabled) return { enabled: false };
  const code = await ensureCode(customer, user);
  const [invited, rewarded, rewards, completed] = await Promise.all([
    Customer.countDocuments({ referredBy: customer._id }),
    Customer.countDocuments({ referredBy: customer._id, referralRewardedAt: { $ne: null } }),
    PromoCode.find({
      eligibleUserIds: user._id,
      code: /^DOST/,
      active: true,
      $or: [{ endDate: null }, { endDate: { $gt: new Date() } }],
      $expr: { $or: [{ $eq: ['$usageLimit', null] }, { $lt: ['$usedCount', '$usageLimit'] }] },
    })
      .select('code discountValue endDate')
      .lean(),
    Order.exists({ customerId: customer._id, status: { $in: DONE } }),
  ]);
  const applyDays = Number(settings.referralApplyDays) || 30;
  const young = Date.now() - new Date(customer.createdAt || Date.now()).getTime() <= applyDays * 86400000;
  return {
    enabled: true,
    code,
    rewardMinor: Number(settings.referralRewardMinor) || 0,
    rewardDays: Number(settings.referralRewardDays) || 60,
    invitedCount: invited,
    rewardedCount: rewarded,
    rewards: rewards.map((p) => ({ code: p.code, amountMinor: p.discountValue, expiresAt: p.endDate })),
    referredBy: Boolean(customer.referredBy),
    canApply: !customer.referredBy && !completed && young,
  };
}

/** Yeni sərnişin dostunun kodunu daxil edir. */
async function applyCode(customer, rawCode) {
  const settings = await getSettings();
  if (!settings.referralEnabled) throw new AppError('REFERRAL_DISABLED', 'Dəvət proqramı hazırda aktiv deyil', 409);
  const code = String(rawCode || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!code) throw new AppError('REFERRAL_CODE_REQUIRED', 'Dəvət kodunu yazın', 400);
  if (customer.referredBy) throw new AppError('REFERRAL_ALREADY_APPLIED', 'Dəvət kodu artıq daxil edilib', 409);
  const applyDays = Number(settings.referralApplyDays) || 30;
  if (Date.now() - new Date(customer.createdAt || Date.now()).getTime() > applyDays * 86400000) {
    throw new AppError('REFERRAL_TOO_LATE', `Dəvət kodunu qeydiyyatdan sonra ${applyDays} gün ərzində daxil etmək olar`, 409);
  }
  if (await Order.exists({ customerId: customer._id, status: { $in: DONE } })) {
    throw new AppError('REFERRAL_TOO_LATE', 'Dəvət kodu yalnız ilk səfərdən əvvəl daxil edilir', 409);
  }
  const inviter = await Customer.findOne({ referralCode: code, deletedAt: null }).select('_id').lean();
  if (!inviter) throw new AppError('REFERRAL_CODE_INVALID', 'Belə dəvət kodu yoxdur', 404);
  if (String(inviter._id) === String(customer._id)) throw new AppError('REFERRAL_SELF', 'Öz kodunuzu daxil edə bilməzsiniz', 400);
  const r = await Customer.updateOne(
    { _id: customer._id, referredBy: null },
    { $set: { referredBy: inviter._id, referralAppliedAt: new Date() } }
  );
  if (!r.modifiedCount) throw new AppError('REFERRAL_ALREADY_APPLIED', 'Dəvət kodu artıq daxil edilib', 409);
  return { applied: true, rewardMinor: Number(settings.referralRewardMinor) || 0 };
}

async function createRewardPromo(userId, amountMinor, days) {
  for (let i = 0; i < 5; i += 1) {
    try {
      return await PromoCode.create({
        code: `DOST${randomPart(6)}`,
        discountType: 'FIXED',
        discountValue: amountMinor,
        usageLimit: 1,
        perUserLimit: 1,
        startDate: new Date(),
        endDate: new Date(Date.now() + days * 86400000),
        active: true,
        eligibleUserIds: [userId],
      });
    } catch (e) {
      if (!(e && e.code === 11000)) throw e;
    }
  }
  return null;
}

/**
 * Səfər bitəndə çağırılır (order.service.completeTrip). Yalnız dəvətlə gəlmiş sərnişinin İLK bitmiş səfəri
 * mükafat verir; referralRewardedAt atomik qoyulur ki, paralel çağırışda iki dəfə verilməsin.
 */
async function rewardAfterTrip(order) {
  const settings = await getSettings();
  if (!settings.referralEnabled) return null;
  const amount = Number(settings.referralRewardMinor) || 0;
  if (amount <= 0) return null;
  const invitee = await Customer.findOneAndUpdate(
    { _id: order.customerId, referredBy: { $ne: null }, referralRewardedAt: null },
    { $set: { referralRewardedAt: new Date() } },
    { new: true }
  );
  if (!invitee) return null;
  const completedBefore = await Order.countDocuments({ customerId: invitee._id, status: { $in: DONE }, _id: { $ne: order._id } });
  if (completedBefore > 0) return null; // köhnə sərnişin (kodu ilk səfərdən sonra daxil edə bilməz, amma ehtiyat)
  const inviter = await Customer.findById(invitee.referredBy).select('userId deletedAt').lean();
  const days = Number(settings.referralRewardDays) || 60;
  const push = require('./push.service');
  const money = `${(amount / 100).toFixed(2)} ₼`;
  const out = {};
  out.invitee = await createRewardPromo(invitee.userId, amount, days);
  if (out.invitee) {
    push.sendToCustomer(invitee._id, {
      title: 'Hədiyyə promo kod 🎁',
      body: `Dəvət mükafatı: növbəti səfərdə ${money} endirim. Kod: ${out.invitee.code}`,
      type: 'referral_reward',
      data: { code: out.invitee.code },
    }).catch(() => {});
  }
  if (inviter && !inviter.deletedAt) {
    out.inviter = await createRewardPromo(inviter.userId, amount, days);
    if (out.inviter) {
      const u = await User.findById(invitee.userId).select('firstName username').lean();
      const who = (u && (u.firstName || u.username)) || 'Dostunuz';
      push.sendToCustomer(inviter._id, {
        title: 'Dostunuz ilk səfərini etdi 🎉',
        body: `${who} sizin kodunuzla qoşuldu. Növbəti səfərdə ${money} endirim. Kod: ${out.inviter.code}`,
        type: 'referral_reward',
        data: { code: out.inviter.code },
      }).catch(() => {});
    }
  }
  return out;
}

module.exports = { ensureCode, overview, applyCode, rewardAfterTrip, prefixFromName, _randomPart: randomPart };
