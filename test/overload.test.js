const overload = require('../src/utils/overload');

const reqOf = (method, path) => ({ method, path, url: path });
function run(method, path) {
  const res = {
    code: 200, headers: {}, body: null, handlers: {},
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
    set(k, v) { this.headers[k] = v; },
    on(ev, fn) { this.handlers[ev] = fn; },
  };
  let nexted = false;
  overload.httpMiddleware(reqOf(method, path), res, () => { nexted = true; });
  return { res, nexted };
}

describe('overload protection', () => {
  afterEach(() => overload._test.reset());

  test('normal load: everything passes', () => {
    expect(run('GET', '/app/news').nexted).toBe(true);
    expect(run('POST', '/customers/orders').nexted).toBe(true);
  });

  test('overloaded: non-critical GET gets 503 SERVER_BUSY with Retry-After', () => {
    overload._test.setLag(1000);
    const r = run('GET', '/customers/orders?page=2');
    expect(r.nexted).toBe(false);
    expect(r.res.code).toBe(503);
    expect(r.res.body.error.code).toBe('SERVER_BUSY');
    expect(Number(r.res.headers['Retry-After'])).toBeGreaterThanOrEqual(5);
    expect(overload.stats().shedHttp).toBe(1);
  });

  test('overloaded: orders, trip steps, active order, offers and auth still work', () => {
    overload._test.setLag(1000);
    for (const [m, p] of [
      ['POST', '/customers/orders'],
      ['POST', '/drivers/orders/65a1b2c3d4e5f6a7b8c9d0e1/accept'],
      ['POST', '/drivers/orders/65a1b2c3d4e5f6a7b8c9d0e1/complete'],
      ['GET', '/customers/orders/active'],
      ['GET', '/customers/orders/65a1b2c3d4e5f6a7b8c9d0e1'],
      ['GET', '/drivers/offers/current'],
      ['GET', '/drivers/me'],
      ['POST', '/auth/refresh'],
      ['GET', '/health'],
    ]) {
      expect([m, p, run(m, p).nexted]).toEqual([m, p, true]);
    }
  });

  test('in-flight counter is released when the response ends', () => {
    const { res } = run('GET', '/drivers/me');
    expect(overload.stats().inflight).toBe(1);
    res.handlers.finish();
    res.handlers.close();
    expect(overload.stats().inflight).toBe(0);
  });

  test('socket admission: soft limit for normal clients, hard limit for priority (drivers / active order)', () => {
    const cap = overload.SOCKET_CAP;
    const soft = Math.floor(cap * 0.9);
    expect(overload.allowSocket({ url: '/socket.io/?EIO=4&transport=websocket' }, soft - 1)).toBe(true);
    expect(overload.allowSocket({ url: '/socket.io/?EIO=4&transport=websocket' }, soft)).toBe(false);
    expect(overload.allowSocket({ url: '/socket.io/?EIO=4&transport=websocket&p=1' }, soft)).toBe(true);
    expect(overload.allowSocket({ url: '/socket.io/?EIO=4&transport=websocket&p=1' }, cap)).toBe(false);
    expect(overload.stats().rejectedSockets).toBe(2);
  });

  test('full server: a priority client takes the place of a browsing customer', () => {
    const cap = overload.SOCKET_CAP;
    let evicted = 0;
    const evictOne = () => { evicted += 1; return true; };
    expect(overload.allowSocket({ url: '/?p=1' }, cap, evictOne)).toBe(true);
    expect(evicted).toBe(1);
    // nobody left to evict → rejected
    expect(overload.allowSocket({ url: '/?p=1' }, cap, () => false)).toBe(false);
    // browsing customers never evict others
    expect(overload.allowSocket({ url: '/?p=0' }, cap, evictOne)).toBe(false);
    expect(evicted).toBe(1);
    expect(overload.stats().evictedSockets).toBe(1);
  });

  test('socket cap follows dyno memory', () => {
    const prev = { ...process.env };
    delete process.env.SOCKET_MAX_PER_PROCESS;
    process.env.MEMORY_AVAILABLE = '1024';
    process.env.BARAS_WORKERS_EFFECTIVE = '1';
    const oneGb = overload._test.computeSocketCap();
    process.env.MEMORY_AVAILABLE = '2560';
    process.env.BARAS_WORKERS_EFFECTIVE = '2';
    const perfM = overload._test.computeSocketCap();
    process.env = prev;
    expect(oneGb).toBeGreaterThan(3500);
    expect(oneGb).toBeLessThan(5000);
    expect(perfM).toBeGreaterThan(oneGb);
  });
});
