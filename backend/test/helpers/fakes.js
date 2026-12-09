const { ObjectId } = require("mongodb");

// ---- minimal in-memory Mongo collection (equality, $in, $ne; $set, $inc) ----
const same = (a, b) => (a instanceof ObjectId || b instanceof ObjectId ? String(a) === String(b) : a === b);

function matches(doc, filter) {
  return Object.entries(filter).every(([field, cond]) => {
    const v = doc[field];
    if (cond && typeof cond === "object" && !(cond instanceof ObjectId) && !(cond instanceof Date)) {
      if ("$in" in cond) return cond.$in.some((x) => same(x, v));
      if ("$ne" in cond) return !same(cond.$ne, v);
    }
    return same(cond, v);
  });
}

function applyUpdate(doc, update) {
  for (const [k, v] of Object.entries(update.$set || {})) doc[k] = v;
  for (const [k, v] of Object.entries(update.$inc || {})) doc[k] = (doc[k] || 0) + v;
}

function createFakeCollection(initial = []) {
  const docs = initial.map((d) => ({ ...d }));

  return {
    docs,
    async insertOne(doc) {
      const _id = doc._id || new ObjectId();
      docs.push({ ...doc, _id });
      return { insertedId: _id };
    },
    async findOne(filter) {
      const d = docs.find((x) => matches(x, filter));
      return d ? { ...d } : null;
    },
    // match + update happen in one synchronous step, like a real atomic findOneAndUpdate
    async findOneAndUpdate(filter, update, opts = {}) {
      await Promise.resolve();
      let candidates = docs.filter((x) => matches(x, filter));
      if (opts.sort?.createdAt === -1) candidates = [...candidates].sort((a, b) => b.createdAt - a.createdAt);
      const d = candidates[0];
      if (!d) return null;
      applyUpdate(d, update);
      return { ...d };
    },
    async updateOne(filter, update) {
      await Promise.resolve();
      const d = docs.find((x) => matches(x, filter));
      if (!d) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(d, update);
      return { matchedCount: 1, modifiedCount: 1 };
    },
  };
}

// ---- minimal Redis: set (EX/NX), get, del, incr, expire ----
function createFakeRedis() {
  const store = new Map();
  return {
    store,
    async set(key, value, ...args) {
      await Promise.resolve();
      if (args.includes("NX") && store.has(key)) return null;
      store.set(key, String(value));
      return "OK";
    },
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async del(key) {
      return store.delete(key) ? 1 : 0;
    },
    async incr(key) {
      const n = Number(store.get(key) || 0) + 1;
      store.set(key, String(n));
      return n;
    },
    async expire() {
      return 1;
    },
  };
}

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

module.exports = { createFakeCollection, createFakeRedis, silentLogger };
