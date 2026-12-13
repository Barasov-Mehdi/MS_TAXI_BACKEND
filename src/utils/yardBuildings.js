/**
 * Həyətdəki kiçik tikililər (köşk, kamelya, çardaq, tövlə): sahəsi maxM2-dən kiçikdir VƏ yardM məsafədə
 * ondan ən azı ratio dəfə böyük bina (əsas ev) var. Belə binalar nömrələnmir.
 *
 * list: [{ xy: [x, y] (metr), area (m²) }, ...] — sahəsi bilinməyən (0) bina kiçik sayılmır.
 * @returns {Set} kiçik sayılan elementlər (list-in özündəki obyektlər)
 */
function yardSmall(list, { maxM2 = 60, yardM = 30, ratio = 2 } = {}) {
  const out = new Set();
  const grid = new Map();
  const cell = yardM;
  list.forEach((b) => {
    const k = `${Math.floor(b.xy[0] / cell)}:${Math.floor(b.xy[1] / cell)}`;
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(b);
  });
  list.forEach((b) => {
    if (!b.area || b.area >= maxM2) return;
    const cx = Math.floor(b.xy[0] / cell);
    const cy = Math.floor(b.xy[1] / cell);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const near = grid.get(`${cx + dx}:${cy + dy}`) || [];
        for (const a of near) {
          if (a !== b && a.area >= b.area * ratio && Math.hypot(a.xy[0] - b.xy[0], a.xy[1] - b.xy[1]) <= yardM) {
            out.add(b);
            return;
          }
        }
      }
    }
  });
  return out;
}

module.exports = { yardSmall };
