// Small seeded PRNG (mulberry32): same seed, same sequence. Used wherever the simulator
// must be reproducible (dataset generation, accuracy harness).
function createRng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)); // inclusive
  next.float = (lo, hi) => lo + next() * (hi - lo);
  next.pick = (arr) => arr[Math.floor(next() * arr.length)];
  next.chance = (p) => next() < p;
  next.shuffle = (arr) => {
    const out = [...arr];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
  return next;
}

// Derive an independent stream from a base seed and a label (e.g. a scenario index).
function childSeed(seed, n) {
  return (Math.imul(seed >>> 0, 2654435761) ^ Math.imul((n + 1) >>> 0, 40503)) >>> 0;
}

module.exports = { createRng, childSeed };
