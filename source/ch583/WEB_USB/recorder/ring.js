import { BYTES_PER_PAIR } from './store.js';

/** Fixed-capacity chronological ring. Indices accepted by readers are buffer-local. */
export class RingPairStore {
  constructor(capacity) {
    this.capacity = Math.max(1, Math.floor(capacity));
    this.ud = new Uint32Array(this.capacity);
    this.iv = new Int32Array(this.capacity);
    this.count = 0;
    this.startAbs = 0;
    this.totalReceived = 0;
    this.evicted = 0;
    this.previousDio = null;
  }
  get length() { return this.count; }
  get endAbs() { return this.totalReceived; }
  get bytes() { return this.capacity * BYTES_PER_PAIR; }
  get chunkCount() { return 1; }
  append(u, i, dio) {
    const abs = this.totalReceived++;
    const slot = abs % this.capacity;
    if (this.count < this.capacity) this.count++;
    else { this.previousDio = this.ud[slot] >>> 24; this.startAbs++; this.evicted++; }
    this.ud[slot] = (u & 0xffffff) | ((dio & 255) << 24);
    this.iv[slot] = i;
    return this.evicted;
  }
  _slot(local) {
    if (local < 0 || local >= this.count) throw new RangeError('ring index outside retained data');
    return (this.startAbs + local) % this.capacity;
  }
  u(k) { return this.ud[this._slot(k)] & 0xffffff; }
  i(k) { return this.iv[this._slot(k)]; }
  dio(k) { return this.ud[this._slot(k)] >>> 24; }
  get(k) { return { u: this.u(k), i: this.i(k), dio: this.dio(k) }; }
  parts() {
    if (!this.count) return [];
    const first = this.startAbs % this.capacity;
    const n1 = Math.min(this.count, this.capacity - first);
    const out = [{ count: n1, ud: this.ud.subarray(first, first + n1), iv: this.iv.subarray(first, first + n1) }];
    if (n1 < this.count) out.push({ count: this.count - n1, ud: this.ud.subarray(0, this.count - n1), iv: this.iv.subarray(0, this.count - n1) });
    return out;
  }
}

const BYTES_BUCKET = 48;
function makeLevel(bucketPairs, slots) {
  return { bucketPairs, capacity: slots, tag: new Float64Array(slots).fill(-1),
    minU: new Uint32Array(slots).fill(0xffffffff), maxU: new Uint32Array(slots),
    minI: new Int32Array(slots).fill(0x7fffffff), maxI: new Int32Array(slots).fill(-0x80000000),
    meanU: new Uint32Array(slots), meanI: new Int32Array(slots), count: new Uint32Array(slots),
    dioOr: new Uint8Array(slots), dioAnd: new Uint8Array(slots).fill(255),
    dioChanges: new Uint32Array(slots), dioChangedMask: new Uint8Array(slots) };
}

/** Absolute-index bounded LOD; buckets are updated incrementally, never rebuilt per chunk. */
export class RingLodPyramid {
  constructor(capacity, { base = 64 } = {}) {
    this.absolute = true;
    this.base = base;
    this.capacityPairs = Math.max(1, capacity);
    const levels = Math.max(1, Math.ceil(Math.log2(this.capacityPairs / base)) + 2);
    this.levels = Array.from({ length: levels }, (_v, k) => {
      const bp = base * (2 ** k);
      return makeLevel(bp, Math.ceil(this.capacityPairs / bp) + 3);
    });
    this.count = 0;
    this.startAbs = 0;
    this._lastDio = null;
  }
  get pairs() { return this.count; }
  get depth() { return this.levels.length; }
  get bytes() { return this.levels.reduce((n, l) => n + l.capacity * BYTES_BUCKET, 0); }
  bucketPairs(level) { return this.base * (2 ** level); }
  addPair(u, i, dio, absIndex = this.count) {
    const d = dio & 255, changed = this._lastDio === null ? 0 : this._lastDio ^ d;
    for (const l of this.levels) {
      const bp = l.bucketPairs, start = Math.floor(absIndex / bp) * bp;
      const slot = (start / bp) % l.capacity;
      if (l.tag[slot] !== start) {
        l.tag[slot] = start; l.minU[slot] = 0xffffffff; l.maxU[slot] = 0;
        l.minI[slot] = 0x7fffffff; l.maxI[slot] = -0x80000000;
        l.meanU[slot] = 0; l.meanI[slot] = 0; l.count[slot] = 0;
        l.dioOr[slot] = 0; l.dioAnd[slot] = 255; l.dioChanges[slot] = 0; l.dioChangedMask[slot] = 0;
      }
      const n = ++l.count[slot];
      if (u < l.minU[slot]) l.minU[slot] = u;
      if (u > l.maxU[slot]) l.maxU[slot] = u;
      if (i < l.minI[slot]) l.minI[slot] = i;
      if (i > l.maxI[slot]) l.maxI[slot] = i;
      l.meanU[slot] = n === 1 ? u : l.meanU[slot] + Math.round((u - l.meanU[slot]) / n);
      l.meanI[slot] = n === 1 ? i : l.meanI[slot] + Math.round((i - l.meanI[slot]) / n);
      l.dioOr[slot] |= d; l.dioAnd[slot] &= d;
      if (changed) { l.dioChanges[slot]++; l.dioChangedMask[slot] |= changed; }
    }
    this.count = Math.max(this.count, absIndex + 1);
    this._lastDio = d;
  }
  bucketAt(level, absIndex) {
    const l = this.levels[level]; if (!l) return null;
    const bp = l.bucketPairs, start = Math.floor(absIndex / bp) * bp, slot = (start / bp) % l.capacity;
    if (l.tag[slot] !== start) return null;
    return { start, slot, level, bucketPairs: bp, count: l.count[slot], minU: l.minU[slot], maxU: l.maxU[slot],
      minI: l.minI[slot], maxI: l.maxI[slot], meanU: l.meanU[slot], meanI: l.meanI[slot],
      dioOr: l.dioOr[slot], dioAnd: l.dioAnd[slot], dioChanges: l.dioChanges[slot], dioChangedMask: l.dioChangedMask[slot] };
  }
  query(source, from, to) {
    let minU = 0xffffffff, maxU = 0, minI = 0x7fffffff, maxI = -0x80000000;
    let sumU = 0, sumI = 0, n = 0, dioOr = 0, dioAnd = 255, dioChanges = 0, changedMask = 0;
    const merge = (x) => {
      if (!x || !x.count) return;
      minU = Math.min(minU, x.minU); maxU = Math.max(maxU, x.maxU);
      minI = Math.min(minI, x.minI); maxI = Math.max(maxI, x.maxI);
      sumU += x.meanU * x.count; sumI += x.meanI * x.count; n += x.count;
      dioOr |= x.dioOr; dioAnd &= x.dioAnd; dioChanges += x.dioChanges; changedMask |= x.dioChangedMask;
    };
    let k = from;
    while (k < to) {
      let part = null;
      const rawHead = from === source.start && from % this.base === 0 && k < from + this.base;
      if (k >= source.start && !rawHead) {
        for (let lev = this.levels.length - 1; lev >= 0; lev--) {
          const bp = this.bucketPairs(lev);
          if (k % bp || k + bp > to) continue;
          const b = this.bucketAt(lev, k);
          if (b && k >= source.start && b.count === bp) { part = b; break; }
        }
      }
      if (part) { merge(part); k += part.bucketPairs; }
      else {
        const u = source.u(k), i = source.i(k), d = source.dio(k);
        const prev = k > source.start ? source.dio(k - 1) : null;
        merge({ count: 1, minU: u, maxU: u, minI: i, maxI: i, meanU: u, meanI: i,
          dioOr: d, dioAnd: d, dioChanges: prev !== null && prev !== d ? 1 : 0,
          dioChangedMask: prev !== null ? prev ^ d : 0 });
        k++;
      }
    }
    return { pairs: n, minU: n ? minU : null, maxU: n ? maxU : null, minI: n ? minI : null,
      maxI: n ? maxI : null, avgU: n ? sumU / n : null, avgI: n ? sumI / n : null,
      dioOr, dioAnd: n ? dioAnd : 0, dioChanges, dioChangedMask: changedMask };
  }
  totalsFor(source, from = source.start, to = source.length) { return this.query(source, from, to); }
}

export function ringSource(store, absoluteStart = () => store.startAbs) {
  return {
    ringStore: store,
    get start() { return absoluteStart(); },
    get length() { return store.endAbs; },
    get retainedLength() { return store.length; },
    u(abs) { return store.u(abs - this.start); },
    i(abs) { return store.i(abs - this.start); },
    dio(abs) { return store.dio(abs - this.start); },
  };
}
