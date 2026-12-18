/**
 * Dispatch ölçüləri (proses daxili, hər capacity nümunəsində sıfırlanır). Yük testində "sürücü niyə gec tapılır"
 * sualına cavab verir: advanceOffer-in hansı mərhələsi yavaşdır, nə qədər sifariş sürücüsüz qalır, səbəb nədir.
 */
let s = null;
function fresh() {
  return {
    advances: 0, offered: 0, noDriver: 0, expired: 0, lostRace: 0,
    ms: { total: 0, load: 0, find: 0, claim: 0, update: 0, notify: 0 }, maxMs: 0,
    ticks: 0, tickMaxMs: 0, dueMax: 0, skip: {},
  };
}
s = fresh();
function add(stage, ms) { s.ms[stage] = (s.ms[stage] || 0) + ms; }
function skip(reason, n = 1) { s.skip[reason] = (s.skip[reason] || 0) + n; }
function take() { const out = s; s = fresh(); return out; }
module.exports = { get: () => s, add, skip, take };
