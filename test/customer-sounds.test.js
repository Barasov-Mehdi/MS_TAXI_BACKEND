/** Sərnişin bildiriş səsləri: hər hadisənin öz kanalı / səsi (v2) və köhnə tətbiqlərlə uyğunluq. */
jest.mock('firebase-admin', () => ({ apps: [], initializeApp: jest.fn(), credential: { cert: jest.fn() }, messaging: jest.fn() }));
jest.mock('../src/models', () => ({ Customer: {}, Driver: {}, User: {} }));

const fs = require('fs');
const path = require('path');
const push = require('../src/services/push.service');

const NEW = 83;
const OLD = 82;

describe('customerStyle', () => {
  test('yeni tətbiq: hər əsas hadisənin ayrıca səsi var', () => {
    const map = {
      driver_assigned: 'snd_driver_found',
      driver_queued: 'snd_driver_queued',
      driver_heading: 'snd_driver_found',
      driver_arrived: 'snd_driver_arrived',
      trip_started: 'snd_trip',
      searching: 'snd_searching',
      trip_stopped: 'snd_alert',
      trip_completed: 'snd_trip_done',
      no_driver: 'snd_no_driver',
      order_cancelled: 'snd_cancelled',
      chat_message: 'snd_message_in',
      support_message: 'snd_support',
      scheduled_reminder: 'snd_reminder',
      news: 'snd_news',
      referral_reward: 'snd_reward',
    };
    for (const [type, sound] of Object.entries(map)) {
      const st = push.customerStyle(type, {}, NEW);
      expect([type, st.sound]).toEqual([type, sound]);
      expect(st.channelId.startsWith('c2_')).toBe(true);
    }
  });

  test('uşaq rejimi və şəhərlərarası: hadisəyə görə səs', () => {
    expect(push.customerStyle('child_trip', { kind: 'stopped' }, NEW).sound).toBe('snd_alert');
    expect(push.customerStyle('child_trip', { kind: 'completed' }, NEW).sound).toBe('snd_trip_done');
    expect(push.customerStyle('intercity', { event: 'tripCancelled' }, NEW).sound).toBe('snd_cancelled');
    expect(push.customerStyle('intercity', { event: 'tripStarted' }, NEW).sound).toBe('snd_trip');
  });

  test('köhnə tətbiq (və versiyası bilinməyən): köhnə c_* kanalları', () => {
    expect(push.customerStyle('driver_queued', {}, OLD).channelId).toBe('c_driver_found');
    expect(push.customerStyle('searching', {}, null).channelId).toBe('c_trip');
    expect(push.customerStyle('naməlum', {}, OLD).channelId).toBe('c_trip');
  });

  test('backend-in göndərdiyi hər v2 kanal və səs tətbiqdə mövcuddur (tətbiq faylı varsa)', () => {
    const app = process.env.CUSTOMER_APP_DIR;
    if (!app) return; // CI-da tətbiq kodu yoxdur
    const kt = fs.readFileSync(path.join(app, 'android/app/src/main/java/com/mstaxi/push/PushChannels.kt'), 'utf8');
    for (const st of Object.values(push.CUSTOMER_STYLE_V2)) {
      expect([st.channelId, kt.includes(`"${st.channelId}"`)]).toEqual([st.channelId, true]);
      expect([st.sound, fs.existsSync(path.join(app, `android/app/src/main/res/raw/${st.sound}.ogg`))]).toEqual([st.sound, true]);
    }
  });
});

describe('customerNotify: sürücü qəbul etdi (DRIVER_ON_THE_WAY)', () => {
  test('"Sürücü tapıldı" bildirişi göndərilir, növbəli sifariş öz növü ilə', async () => {
    jest.resetModules();
    const sent = [];
    jest.doMock('../src/services/push.service', () => ({ sendToCustomer: jest.fn(async (id, m) => { sent.push(m); return true; }) }));
    jest.doMock('../src/models', () => {
      const q = (v) => ({ select: () => ({ lean: async () => v }) });
      return {
        Order: { findById: () => q({ _id: 'o9', customerId: 'c9', driverId: 'd9', status: 'DRIVER_ON_THE_WAY' }) },
        Driver: { findById: () => q({ userId: 'u9' }) },
        User: { findById: () => q({ firstName: 'Elvin' }) },
        Vehicle: { findById: () => q(null), findOne: () => q(null) },
        Customer: { findById: () => q({ language: 'az' }) },
      };
    });
    const notify = require('../src/services/customerNotify');
    notify.onCustomerEvent('c9', 'order_status_changed', { orderId: 'o9', status: 'DRIVER_ON_THE_WAY' });
    notify.onCustomerEvent('c9', 'order_status_changed', { orderId: 'o10', status: 'DRIVER_FINISHING_CURRENT_TRIP' });
    notify.onCustomerEvent('c9', 'order_status_changed', { orderId: 'o10', status: 'DRIVER_HEADING_TO_CUSTOMER' });
    await new Promise((r) => setTimeout(r, 50));
    expect(sent.map((m) => m.type)).toEqual(['driver_assigned', 'driver_queued', 'driver_heading']);
  });
});
