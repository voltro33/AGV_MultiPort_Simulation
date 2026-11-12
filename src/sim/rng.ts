// Seeded, keyed random streams.
//
// Every stochastic quantity draws from a stream identified by (seed, key).
// Keys such as "svc:qc:<jobId>" make a draw independent of event order, so two
// policies compared on the same seed face identical service times and demand
// (common random numbers). Only integer math and sqrt are used, which keeps
// the streams reproducible across JavaScript engines.

export function hash32(str: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // final avalanche
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export class Rng {
  private a: number;

  constructor(seed: number, key = '') {
    this.a = hash32(key, (seed ^ 0x9e3779b9) >>> 0) || 1;
    for (let i = 0; i < 3; i++) this.next();
  }

  /** Uniform in [0, 1). mulberry32. */
  next(): number {
    this.a = (this.a + 0x6d2b79f5) >>> 0;
    let t = this.a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  range(a: number, b: number): number {
    return a + (b - a) * this.next();
  }

  int(n: number): number {
    return Math.floor(this.next() * n);
  }

  pick<T>(arr: readonly T[]): T {
    return arr[this.int(arr.length)];
  }

  /** Triangular distribution: bounded, skewable, and needs only sqrt. */
  tri(min: number, mode: number, max: number): number {
    const u = this.next();
    const f = (mode - min) / (max - min);
    if (u < f) return min + Math.sqrt(u * (max - min) * (mode - min));
    return max - Math.sqrt((1 - u) * (max - min) * (max - mode));
  }
}

/** One-shot keyed draw helpers. */
export function keyedTri(seed: number, key: string, min: number, mode: number, max: number): number {
  return new Rng(seed, key).tri(min, mode, max);
}

/** Incremental 64-bit-ish trace hash (two independent 32-bit FNV lanes). */
export class TraceHash {
  private h1 = 0x811c9dc5;
  private h2 = 0x9747b28c;

  add(n: number): void {
    const x = n | 0;
    this.h1 = Math.imul(this.h1 ^ (x & 0xffff), 0x01000193);
    this.h1 = Math.imul(this.h1 ^ (x >>> 16), 0x01000193);
    this.h2 = Math.imul(this.h2 ^ x, 0x5bd1e995);
    this.h2 ^= this.h2 >>> 15;
  }

  add4(a: number, b: number, c: number, d: number): void {
    this.add(a);
    this.add(b);
    this.add(c);
    this.add(d);
  }

  hex(): string {
    const p = (v: number) => (v >>> 0).toString(16).padStart(8, '0');
    return p(this.h1) + p(this.h2);
  }
}
