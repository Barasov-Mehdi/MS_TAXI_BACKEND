/**
 * Testlər üçün kiçik yaddaşdaxili Mongoose modeli (MongoDB olmadan).
 * Hər əməliyyat asinxrondur və bir "tick" gözləyir — paralel sorğular real kimi bir-birinə qarışır.
 * updateOne / findOneAndUpdate bir sənəd üzrə ATOMİKDİR (MongoDB kimi): şərt yoxlanışı və yazı arasında
 * başqa əməliyyat araya girmir. Dəstəklənən sorğu operatorları: bərabərlik, $in, $nin, $ne, $gt, $gte, $lt, $lte, $or, $exists.
 */
const mongoose = require('mongoose');

const tick = () => new Promise((r) => setImmediate(r));
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v), reviveDates));
function reviveDates(k, v) {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) ? new Date(v) : v;
}
const norm = (v) => {
  if (v == null) return v;
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'object' && (v._bsontype === 'ObjectId' || v instanceof mongoose.Types.ObjectId)) return String(v);
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) return new Date(v).getTime();
  return v;
};
const get = (doc, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);

function matchValue(val, cond) {
  if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId) && !Array.isArray(cond)
    && Object.keys(cond).some((k) => k.startsWith('$'))) {
    return Object.entries(cond).every(([op, arg]) => {
      const v = norm(val);
      switch (op) {
        case '$in': return arg.map(norm).includes(v);
        case '$nin': return !arg.map(norm).includes(v);
        case '$ne': return v !== norm(arg);
        case '$gt': return v != null && v > norm(arg);
        case '$gte': return v != null && v >= norm(arg);
        case '$lt': return v != null && v < norm(arg);
        case '$lte': return v != null && v <= norm(arg);
        case '$exists': return arg ? val !== undefined : val === undefined;
        default: throw new Error(`op yoxdur: ${op}`);
      }
    });
  }
  if (Array.isArray(val) && !Array.isArray(cond)) return val.map(norm).includes(norm(cond));
  return norm(val) === norm(cond);
}

function matches(doc, filter = {}) {
  return Object.entries(filter).every(([k, cond]) => {
    if (k === '$or') return cond.some((f) => matches(doc, f));
    if (k === '$and') return cond.every((f) => matches(doc, f));
    return matchValue(get(doc, k), cond);
  });
}

function setPath(doc, path, value) {
  const keys = path.split('.');
  let o = doc;
  keys.slice(0, -1).forEach((k) => { if (o[k] == null || typeof o[k] !== 'object') o[k] = {}; o = o[k]; });
  o[keys[keys.length - 1]] = value;
}

function applyUpdate(doc, update) {
  const u = Object.keys(update).some((k) => k.startsWith('$')) ? update : { $set: update };
  Object.entries(u.$set || {}).forEach(([k, v]) => setPath(doc, k, clone(v)));
  Object.entries(u.$inc || {}).forEach(([k, v]) => setPath(doc, k, (get(doc, k) || 0) + v));
  Object.entries(u.$push || {}).forEach(([k, v]) => { const arr = get(doc, k) || []; arr.push(clone(v)); setPath(doc, k, arr); });
  doc.updatedAt = new Date();
}

class Query {
  constructor(exec) { this.exec = exec; this.opts = {}; }
  sort(s) { this.opts.sort = s; return this; }
  skip(n) { this.opts.skip = n; return this; }
  limit(n) { this.opts.limit = n; return this; }
  select() { return this; }
  session() { return this; }
  lean() { return this; }
  then(res, rej) { return this.exec(this.opts).then(res, rej); }
  catch(rej) { return this.then(undefined, rej); }
}

function makeModel(name, { defaults = {}, unique = [], statics = {} } = {}) {
  const docs = new Map();
  const ordered = () => [...docs.values()];
  const findMany = (filter, opts = {}) => {
    let list = ordered().filter((d) => matches(d, filter));
    if (opts.sort) {
      const [[k, dir]] = Object.entries(opts.sort);
      list.sort((a, b) => ((norm(get(a, k)) > norm(get(b, k)) ? 1 : -1) * dir));
    }
    if (opts.skip) list = list.slice(opts.skip);
    if (opts.limit) list = list.slice(0, opts.limit);
    return list.map(clone);
  };
  const checkUnique = (doc, selfId) => {
    unique.forEach(({ fields, partial }) => {
      if (partial && !matches(doc, partial)) return;
      const clash = ordered().find((d) => String(d._id) !== String(selfId) && (!partial || matches(d, partial))
        && fields.every((f) => norm(get(d, f)) === norm(get(doc, f))));
      if (clash) { const e = new Error('E11000 duplicate key'); e.code = 11000; throw e; }
    });
  };
  const Model = {
    modelName: name,
    _docs: docs,
    ...statics,
    _reset() { docs.clear(); },
    _all() { return ordered().map(clone); },
    _insert(data) {
      const doc = { _id: new mongoose.Types.ObjectId(), ...clone(defaults), ...clone(data), createdAt: new Date(), updatedAt: new Date() };
      checkUnique(doc, null);
      docs.set(String(doc._id), doc);
      return clone(doc);
    },
    async create(data) {
      await tick();
      if (Array.isArray(data)) return data.map((d) => Model._wrap(Model._insert(d)));
      return Model._wrap(Model._insert(data));
    },
    _wrap(obj) { return { ...obj, toObject: () => clone(obj) }; },
    findById(id) { return new Query(async () => { await tick(); const d = docs.get(String(id)); return d ? clone(d) : null; }); },
    findOne(filter) { return new Query(async (o) => { await tick(); return findMany(filter, { ...o, limit: 1 })[0] || null; }); },
    find(filter = {}) { return new Query(async (o) => { await tick(); return findMany(filter, o); }); },
    async countDocuments(filter = {}) { await tick(); return findMany(filter).length; },
    exists(filter) { return new Query(async () => { await tick(); const d = findMany(filter)[0]; return d ? { _id: d._id } : null; }); },
    distinct(field, filter = {}) { return new Query(async () => { await tick(); return [...new Set(findMany(filter).map((d) => get(d, field)))]; }); },
    async updateOne(filter, update) {
      await tick();
      const d = ordered().find((x) => matches(x, filter)); // atomik: tapma + yazı arada gözləmə olmadan
      if (!d) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(d, update);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async updateMany(filter, update) {
      await tick();
      const list = ordered().filter((x) => matches(x, filter));
      list.forEach((d) => applyUpdate(d, update));
      return { matchedCount: list.length, modifiedCount: list.length };
    },
    findOneAndUpdate(filter, update, opts = {}) {
      return new Query(async () => {
        await tick();
        const d = ordered().find((x) => matches(x, filter));
        if (!d) return null;
        const before = clone(d);
        applyUpdate(d, update);
        return opts.new ? clone(d) : before;
      });
    },
    async deleteOne(filter) {
      await tick();
      const d = ordered().find((x) => matches(x, filter));
      if (d) docs.delete(String(d._id));
      return { deletedCount: d ? 1 : 0 };
    },
    async aggregate() { return []; },
  };
  return Model;
}

module.exports = { makeModel, matches };
