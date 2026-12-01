/**
 * İlk sifarişdə müştəridən istifadəçi adı soruşulmur: server özü unikal ad yaradır.
 */
const mockUpdates = [];
let mockTaken = new Set();
let mockStored = null;

jest.mock('../src/models', () => ({
  User: {
    updateOne: async (filter, update) => {
      mockUpdates.push({ filter, update });
      const name = update.$set.username;
      if (mockTaken.has(name)) {
        const e = new Error('dup');
        e.code = 11000;
        throw e;
      }
      if (mockStored) return { modifiedCount: 0 }; // paralel sorğu artıq yazıb
      mockStored = name;
      return { modifiedCount: 1 };
    },
    findById: () => ({ select: () => ({ lean: async () => ({ username: mockStored, usernameLower: mockStored }) }) }),
  },
}));

const { ensureUsername } = require('../src/services/username.service');
const { parseUsername } = require('../src/utils/validators');

beforeEach(() => {
  mockUpdates.length = 0;
  mockTaken = new Set();
  mockStored = null;
});

test('adı yoxdursa yaradılır və serverin qaydasına uyğundur', async () => {
  const user = { _id: 'u1' };
  const name = await ensureUsername(user);
  expect(name).toMatch(/^baras\d{6}$/);
  expect(parseUsername(name)).toBeTruthy();
  expect(user.username).toBe(name); // yaddaşdakı sənəd də yenilənir (sonrakı save() üstünə yazmasın)
});

test('artıq adı varsa toxunulmur', async () => {
  const user = { _id: 'u1', username: 'ali_77' };
  expect(await ensureUsername(user)).toBe('ali_77');
  expect(mockUpdates).toHaveLength(0);
});

test('ad tutulubsa başqa ad sınanır', async () => {
  const realRandom = Math.random;
  const seq = [0.1, 0.1, 0.5];
  Math.random = () => (seq.length ? seq.shift() : 0.9);
  mockTaken.add(`baras${Math.floor(100000 + 0.1 * 900000)}`);
  try {
    const name = await ensureUsername({ _id: 'u1' });
    expect(mockUpdates.length).toBeGreaterThanOrEqual(2);
    expect(mockTaken.has(name)).toBe(false);
  } finally {
    Math.random = realRandom;
  }
});

test('paralel sorğu adı artıq yazıbsa, bazadakı ad qaytarılır (iki fərqli ad yaranmır)', async () => {
  mockStored = 'baras111111';
  const user = { _id: 'u1' };
  expect(await ensureUsername(user)).toBe('baras111111');
  expect(user.username).toBe('baras111111');
});
