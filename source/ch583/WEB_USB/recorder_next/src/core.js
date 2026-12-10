/*
 * PowerProfiler Viewer core: protocol parser, bounded 7-byte ring and
 * incrementally maintained multiresolution summaries.
 *
 * This file intentionally has no DOM/Worker dependencies. It is inlined by
 * build.mjs into the standalone browser page and can also be loaded in Node
 * tests through vm.
 */
const PPCore = (() => {
  'use strict';

  const CMD = {
    VER: 0x00,
    CFG: 0x01,
    STA: 0x03,
    GRG: 0x10,
    PVER: 0x14,
    UART_CFG: 0x15,
    FRD: 0x18,
    ECAD: 0x38,
    EADC: 0x3A,
    SEQ: 0x3B,
    // UART RX frames carry raw bytes in their payload.
    UART: 0x3C,
    I2C_PWR: 0x40,
    ERR_FLAG: 0x80,
  };

  const GROUP_BYTES = 7;
  const BASE = 64;                 // must stay a power of two
  const RAW_BYTES_PER_PAIR = 7;    // U24 LE, signed I24 LE, DIO8
  const MAX_TRIGGER_PAIRS = 250000;
  const U32_EMPTY = 0xFFFFFFFF;

  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  function signed24(v) {
    return (v & 0x800000) ? v - 0x1000000 : v;
  }

  function decodeStatus(payload) {
    const out = {
      blocksWritten: null,
      blocksDropped: null,
      readsLostRing: null,
      i2cErrors: null,
      uartSwDroppedBytes: null,
      uartHwOverruns: null,
      uartLineErrors: null,
    };
    if (payload.length >= 4) {
      const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      out.blocksWritten = dv.getUint32(0, true);
      if (payload.length >= 8) out.blocksDropped = dv.getUint32(4, true);
      if (payload.length >= 12) out.readsLostRing = dv.getUint32(8, true);
      if (payload.length >= 16) out.i2cErrors = dv.getUint32(12, true);
      if (payload.length >= 20) out.uartSwDroppedBytes = dv.getUint32(16, true);
      if (payload.length >= 24) out.uartHwOverruns = dv.getUint32(20, true);
      if (payload.length >= 28) out.uartLineErrors = dv.getUint32(24, true);
    }
    return out;
  }

  function hasUartCapability(payload) {
    return !!payload && payload.length >= 4 && payload[0] >= 3 && (payload[1] & 0x02) !== 0;
  }

  function validUartBaud(baud) {
    return Number.isInteger(baud) && baud >= 300 && baud <= 921600;
  }

  function encodeUartCfg(baud) {
    // Zero is the protocol's explicit disarm command; user-selected baud is
    // validated separately as 300..921600.
    if (!Number.isInteger(baud) || (baud !== 0 && !validUartBaud(baud))) {
      throw new RangeError('Скорость UART должна быть 0 для disarm или целым числом 300…921600 бод');
    }
    const packet = new Uint8Array(6);
    packet[0] = 4;
    packet[1] = CMD.UART_CFG;
    new DataView(packet.buffer).setUint32(2, baud, true);
    return packet;
  }

  function checkUartCfgReply(reply, expectedBaud) {
    if (!reply) return { ok: false, reason: 'нет ответа или таймаут' };
    if (reply.cmd === (CMD.UART_CFG | CMD.ERR_FLAG)) {
      return { ok: false, reason: 'прошивка отвергла UART_CFG (ERR)' };
    }
    if (reply.cmd !== CMD.UART_CFG || !reply.payload || reply.payload.length !== 4) {
      return { ok: false, reason: 'неверная длина или команда ответа UART_CFG' };
    }
    const echoedBaud = new DataView(reply.payload.buffer, reply.payload.byteOffset, 4).getUint32(0, true);
    if (echoedBaud !== expectedBaud) {
      return { ok: false, reason: 'UART_CFG вернул другую скорость (' + echoedBaud + ')' };
    }
    return { ok: true, baud: echoedBaud };
  }

  function createUtf8StreamDecoder(decoder = new TextDecoder('utf-8', { fatal: false })) {
    return {
      decode(bytes) { return decoder.decode(bytes, { stream: true }); },
      flush() { return decoder.decode(); },
    };
  }

  /** Incremental [size][cmd][payload] parser. All command payloads stay framed. */
  class StreamParser {
    constructor(opts = {}) {
      this.onPair = opts.onPair || null;
      this.onFrame = opts.onFrame || null;
      this.onStatus = opts.onStatus || null;
      this.onUart = opts.onUart || null;
      this.onSeq = opts.onSeq || null;
      this.onMisalign = opts.onMisalign || null;
      this.onDeviceError = opts.onDeviceError || null;
      this.uartCommands = new Set(opts.uartCommands || [CMD.UART]);
      this.buf = new Uint8Array(opts.bufferBytes || 16384);
      this.head = 0;
      this.tail = 0;
      this.frames = 0;
      this.pairs = 0;
      this.badFrames = 0;
      this.deviceErrors = 0;
    }

    reset() {
      this.head = 0;
      this.tail = 0;
    }

    get pending() {
      return this.tail - this.head;
    }

    push(bytes) {
      const n = bytes.length;
      if (!n) return 0;
      this._ensure(n);
      this.buf.set(bytes, this.tail);
      this.tail += n;
      this._parse();
      return n;
    }

    _ensure(n) {
      if (this.tail + n <= this.buf.length) return;
      const pending = this.tail - this.head;
      if (pending + n <= this.buf.length) {
        this.buf.copyWithin(0, this.head, this.tail);
        this.head = 0;
        this.tail = pending;
        return;
      }
      let size = this.buf.length;
      while (size < pending + n) size *= 2;
      const next = new Uint8Array(size);
      next.set(this.buf.subarray(this.head, this.tail));
      this.buf = next;
      this.head = 0;
      this.tail = pending;
    }

    _parse() {
      const b = this.buf;
      while (this.tail - this.head >= 2) {
        const size = b[this.head];
        const cmd = b[this.head + 1];
        const total = size + 2;
        if (this.tail - this.head < total) break;
        const payloadAt = this.head + 2;
        const payload = b.subarray(payloadAt, payloadAt + size);
        this.frames++;

        const isError = (cmd & CMD.ERR_FLAG) !== 0;
        const plainCmd = cmd & 0x7F;
        if (isError) {
          // PVER ERR is expected from firmware that does not support UART,
          // not a capture/device failure. Still deliver it to the command waiter.
          if (plainCmd !== CMD.PVER) {
            this.deviceErrors++;
            if (this.onDeviceError) this.onDeviceError(plainCmd, payload);
          }
          if (this.onFrame) this.onFrame(cmd, payload);
        } else if (plainCmd === CMD.EADC || plainCmd === CMD.SEQ) {
          let dataAt = 0;
          if (plainCmd === CMD.SEQ) {
            if (size >= 2 && this.onSeq) this.onSeq(payload[0] | (payload[1] << 8));
            dataAt = 2;
          }
          if (size < dataAt || (size - dataAt) % GROUP_BYTES !== 0) {
            this.badFrames++;
            if (this.onMisalign) this.onMisalign(size, plainCmd);
          } else {
            for (let p = dataAt; p < size; p += GROUP_BYTES) {
              const u = payload[p] | (payload[p + 1] << 8) | (payload[p + 2] << 16);
              const i = signed24(payload[p + 3] | (payload[p + 4] << 8) | (payload[p + 5] << 16));
              const dio = payload[p + 6];
              if (this.onPair) this.onPair(u, i, dio);
              this.pairs++;
            }
          }
        } else {
          if (plainCmd === CMD.STA && this.onStatus) this.onStatus(decodeStatus(payload));
          if (this.uartCommands.has(plainCmd) && this.onUart) this.onUart(payload, plainCmd);
          // STA/PVER/CFG/GRG/etc. must reach the command waiter exactly like
          // the old pp.js RX path. Never swallow a response here.
          if (this.onFrame) this.onFrame(plainCmd, payload);
        }
        this.head += total;
      }
      if (this.head === this.tail) {
        this.head = this.tail = 0;
      } else if (this.head > 65536 && this.head * 2 > this.tail) {
        this.buf.copyWithin(0, this.head, this.tail);
        this.tail -= this.head;
        this.head = 0;
      }
    }
  }

  function resetAcc(a) {
    a.pairs = 0;
    a.minU = U32_EMPTY;
    a.maxU = 0;
    a.minI = 0x7FFFFFFF;
    a.maxI = -0x80000000;
    a.sumU = 0;
    a.sumI = 0;
    a.sumUI = 0;
    a.dioOr = 0;
    a.dioAnd = 255;
    a.dioFirst = 0;
    a.dioLast = 0;
    a.dioChanges = 0;
    a.dioChangedMask = 0;
    return a;
  }

  function makeAcc() {
    return resetAcc({});
  }

  function accAddSample(a, u, i, d) {
    if (a.pairs === 0) {
      a.minU = u;
      a.maxU = u;
      a.minI = i;
      a.maxI = i;
      a.dioOr = d;
      a.dioAnd = d;
      a.dioFirst = d;
      a.dioChanges = 0;
      a.dioChangedMask = 0;
    } else {
      if (u < a.minU) a.minU = u;
      if (u > a.maxU) a.maxU = u;
      if (i < a.minI) a.minI = i;
      if (i > a.maxI) a.maxI = i;
      a.dioOr |= d;
      a.dioAnd &= d;
      if (d !== a.dioLast) {
        a.dioChanges++;
        a.dioChangedMask |= (a.dioLast ^ d);
      }
    }
    a.sumU += u;
    a.sumI += i;
    a.sumUI += u * i;
    a.pairs++;
    a.dioLast = d;
  }

  // A full summary bucket describes transitions strictly INSIDE the bucket.
  // Transitions on its left edge are added by the caller, so concatenating
  // buckets never loses or double-counts a DIO edge.
  function accAddBucket(a, b) {
    if (!b || !b.pairs) return;
    if (a.pairs === 0) {
      a.minU = b.minU;
      a.maxU = b.maxU;
      a.minI = b.minI;
      a.maxI = b.maxI;
      a.sumU = b.sumU;
      a.sumI = b.sumI;
      a.sumUI = b.sumUI;
      a.dioOr = b.dioOr;
      a.dioAnd = b.dioAnd;
      a.dioFirst = b.dioFirst;
      a.dioChanges = b.dioChanges;
      a.dioChangedMask = b.dioChangedMask;
    } else {
      if (b.minU < a.minU) a.minU = b.minU;
      if (b.maxU > a.maxU) a.maxU = b.maxU;
      if (b.minI < a.minI) a.minI = b.minI;
      if (b.maxI > a.maxI) a.maxI = b.maxI;
      a.sumU += b.sumU;
      a.sumI += b.sumI;
      a.sumUI += b.sumUI;
      a.dioOr |= b.dioOr;
      a.dioAnd &= b.dioAnd;
      if (a.dioLast !== b.dioFirst) {
        a.dioChanges++;
        a.dioChangedMask |= (a.dioLast ^ b.dioFirst);
      }
      a.dioChanges += b.dioChanges;
      a.dioChangedMask |= b.dioChangedMask;
    }
    a.pairs += b.pairs;
    a.dioLast = b.dioLast;
  }

  function accResult(a) {
    const n = a.pairs;
    return {
      pairs: n,
      minU: n ? a.minU : null,
      maxU: n ? a.maxU : null,
      minI: n ? a.minI : null,
      maxI: n ? a.maxI : null,
      avgU: n ? a.sumU / n : null,
      avgI: n ? a.sumI / n : null,
      dioOr: n ? a.dioOr : 0,
      dioAnd: n ? a.dioAnd : 0,
      dioChanges: n ? a.dioChanges : 0,
      dioChangedMask: n ? a.dioChangedMask : 0,
      exact: true,
    };
  }

  function makeLevel(bucketPairs, slots) {
    return {
      bucketPairs,
      slots,
      tag: new Uint32Array(slots).fill(U32_EMPTY),
      minU: new Uint32Array(slots),
      maxU: new Uint32Array(slots),
      minI: new Int32Array(slots),
      maxI: new Int32Array(slots),
      sumU: new Float64Array(slots),
      sumI: new Float64Array(slots),
      sumUI: new Float64Array(slots),
      dioOr: new Uint8Array(slots),
      dioAnd: new Uint8Array(slots),
      dioFirst: new Uint8Array(slots),
      dioLast: new Uint8Array(slots),
      dioChanges: new Uint32Array(slots),
      dioChangedMask: new Uint8Array(slots),
    };
  }

  function levelBytes(l) {
    // tag + 4 extrema + 3 Float64 sums + five byte-wide DIO fields + changes
    return l.slots * (4 + 4 * 4 + 8 * 3 + 1 * 5 + 4);
  }

  /**
   * Fixed-capacity chronological ring.
   *
   * Raw samples use 7 bytes, not 8. Only level 0 is updated for every sample;
   * a completed pair of child buckets is rolled into its parent. Therefore the
   * amortized number of summary writes is two per sample, independent of the
   * number of zoom levels.
   */
  class RingStore {
    constructor(requestedCapacity, opts = {}) {
      this.base = BASE;
      const requested = Math.max(1, Math.floor(requestedCapacity || 1));
      this.capacity = Math.max(this.base, Math.ceil(requested / this.base) * this.base);
      this.raw = new Uint8Array(this.capacity * RAW_BYTES_PER_PAIR);
      this.count = 0;
      this.totalReceived = 0;
      this.startAbs = 0;
      this.evicted = 0;
      this.startSlot = 0;
      this.writeSlot = 0;
      this.levels = [];
      for (let bw = this.base; ; bw *= 2) {
        this.levels.push(makeLevel(bw, Math.ceil(this.capacity / bw) + 2));
        if (bw >= this.capacity) break;
      }
      this.baseAcc = makeAcc();
      this._bucketA = { pairs: this.base };
      this._bucketB = { pairs: this.base };
      this._queryA = makeAcc();
      this._queryB = makeAcc();
      this._columnAcc = makeAcc();
      this._rawAcc = makeAcc();
      this.base = BASE;
      if (opts.onAllocated) opts.onAllocated(this.storageInfo());
    }

    get length() { return this.count; }
    get endAbs() { return this.totalReceived; }
    get bytes() { return this.raw.byteLength; }
    get summaryBytes() {
      let n = 0;
      for (const l of this.levels) n += levelBytes(l);
      return n;
    }
    get depth() { return this.levels.length; }

    storageInfo() {
      return {
        capacity: this.capacity,
        rawBytes: this.bytes,
        summaryBytes: this.summaryBytes,
        totalBytes: this.bytes + this.summaryBytes,
        levels: this.levels.length,
        base: this.base,
      };
    }

    clear() {
      this.raw.fill(0);
      this.count = 0;
      this.totalReceived = 0;
      this.startAbs = 0;
      this.evicted = 0;
      this.startSlot = 0;
      this.writeSlot = 0;
      for (const l of this.levels) l.tag.fill(U32_EMPTY);
      resetAcc(this.baseAcc);
    }

    /** Start an empty ring at an arbitrary absolute sample index. */
    resetAbsolute(abs) {
      this.clear();
      this.totalReceived = Math.max(0, Math.floor(abs || 0));
      this.startAbs = this.totalReceived;
    }

    _advance(slot) {
      slot++;
      return slot === this.capacity ? 0 : slot;
    }

    append(u, i, dio) {
      const abs = this.totalReceived;
      const slot = this.writeSlot;
      const off = slot * RAW_BYTES_PER_PAIR;
      const uu = u & 0xFFFFFF;
      const ii = i & 0xFFFFFF;
      const d = dio & 255;
      this.raw[off] = uu & 255;
      this.raw[off + 1] = (uu >>> 8) & 255;
      this.raw[off + 2] = (uu >>> 16) & 255;
      this.raw[off + 3] = ii & 255;
      this.raw[off + 4] = (ii >>> 8) & 255;
      this.raw[off + 5] = (ii >>> 16) & 255;
      this.raw[off + 6] = d;

      this.writeSlot = this._advance(slot);
      this.totalReceived = abs + 1;
      if (this.count < this.capacity) {
        this.count++;
      } else {
        this.startAbs++;
        this.evicted++;
        this.startSlot = this._advance(this.startSlot);
      }

      if ((abs & (this.base - 1)) === 0) resetAcc(this.baseAcc);
      accAddSample(this.baseAcc, uu, signed24(ii), d);
      if ((abs & (this.base - 1)) === this.base - 1) {
        this._finishBaseBucket(Math.floor(abs / this.base));
      }
      return this.evicted;
    }

    _writeSummary(levelIndex, bucketIndex, a) {
      const l = this.levels[levelIndex];
      const slot = bucketIndex % l.slots;
      l.tag[slot] = bucketIndex;
      l.minU[slot] = a.minU;
      l.maxU[slot] = a.maxU;
      l.minI[slot] = a.minI;
      l.maxI[slot] = a.maxI;
      l.sumU[slot] = a.sumU;
      l.sumI[slot] = a.sumI;
      l.sumUI[slot] = a.sumUI;
      l.dioOr[slot] = a.dioOr;
      l.dioAnd[slot] = a.dioAnd;
      l.dioFirst[slot] = a.dioFirst;
      l.dioLast[slot] = a.dioLast;
      l.dioChanges[slot] = a.dioChanges;
      l.dioChangedMask[slot] = a.dioChangedMask;
    }

    _readBucket(levelIndex, bucketIndex, out) {
      const l = this.levels[levelIndex];
      if (!l) return null;
      const slot = bucketIndex % l.slots;
      if (l.tag[slot] !== bucketIndex) return null;
      out.pairs = l.bucketPairs;
      out.minU = l.minU[slot];
      out.maxU = l.maxU[slot];
      out.minI = l.minI[slot];
      out.maxI = l.maxI[slot];
      out.sumU = l.sumU[slot];
      out.sumI = l.sumI[slot];
      out.sumUI = l.sumUI[slot];
      out.dioOr = l.dioOr[slot];
      out.dioAnd = l.dioAnd[slot];
      out.dioFirst = l.dioFirst[slot];
      out.dioLast = l.dioLast[slot];
      out.dioChanges = l.dioChanges[slot];
      out.dioChangedMask = l.dioChangedMask[slot];
      return out;
    }

    _finishBaseBucket(bucketIndex) {
      // Первый блок после resetAbsolute может быть неполным. Он остаётся
      // доступным только как сырой хвост/голова, а не как полный summary-бакет.
      if (this.baseAcc.pairs !== this.base) {
        resetAcc(this.baseAcc);
        return;
      }
      this._writeSummary(0, bucketIndex, this.baseAcc);
      let childLevel = 0;
      let childIndex = bucketIndex;
      let parentAcc = this._queryA;
      const a = this._bucketA;
      const b = this._bucketB;
      while ((childIndex & 1) === 1 && childLevel + 1 < this.levels.length) {
        const parentIndex = Math.floor(childIndex / 2);
        const left = this._readBucket(childLevel, childIndex - 1, a);
        const right = this._readBucket(childLevel, childIndex, b);
        if (!left || !right) break;
        resetAcc(parentAcc);
        accAddBucket(parentAcc, left);
        accAddBucket(parentAcc, right);
        this._writeSummary(childLevel + 1, parentIndex, parentAcc);
        childLevel++;
        childIndex = parentIndex;
      }
      resetAcc(this.baseAcc);
    }

    _slotOfAbs(abs) {
      let slot = this.startSlot + (abs - this.startAbs);
      if (slot >= this.capacity) slot -= this.capacity;
      return slot;
    }

    u(abs) {
      if (abs < this.startAbs || abs >= this.endAbs) return 0;
      const p = this._slotOfAbs(abs) * RAW_BYTES_PER_PAIR;
      return this.raw[p] | (this.raw[p + 1] << 8) | (this.raw[p + 2] << 16);
    }

    i(abs) {
      if (abs < this.startAbs || abs >= this.endAbs) return 0;
      const p = this._slotOfAbs(abs) * RAW_BYTES_PER_PAIR;
      return signed24(this.raw[p + 3] | (this.raw[p + 4] << 8) | (this.raw[p + 5] << 16));
    }

    dio(abs) {
      if (abs < this.startAbs || abs >= this.endAbs) return 0;
      return this.raw[this._slotOfAbs(abs) * RAW_BYTES_PER_PAIR + 6];
    }

    get(abs) {
      return { u: this.u(abs), i: this.i(abs), dio: this.dio(abs) };
    }

    _addRawRange(a, from, to) {
      if (to <= from) return;
      let slot = this._slotOfAbs(from);
      const raw = this.raw;
      for (let k = from; k < to; k++) {
        const p = slot * RAW_BYTES_PER_PAIR;
        const u = raw[p] | (raw[p + 1] << 8) | (raw[p + 2] << 16);
        const i = signed24(raw[p + 3] | (raw[p + 4] << 8) | (raw[p + 5] << 16));
        accAddSample(a, u, i, raw[p + 6]);
        slot = this._advance(slot);
      }
    }

    /** Exact min/max/mean and DIO transitions for an arbitrary absolute range. */
    summarizeExact(from, to, out = makeAcc()) {
      resetAcc(out);
      from = Math.max(this.startAbs, Math.floor(from));
      to = Math.min(this.endAbs, Math.ceil(to));
      if (to <= from) return out;
      let pos = from;
      const bucket = this._bucketA;
      while (pos < to) {
        let merged = false;
        if ((pos & (this.base - 1)) === 0) {
          for (let lev = this.levels.length - 1; lev >= 0; lev--) {
            const bw = this.levels[lev].bucketPairs;
            if (pos + bw > to || pos % bw !== 0) continue;
            const bi = pos / bw;
            if (this._readBucket(lev, bi, bucket)) {
              accAddBucket(out, bucket);
              pos += bw;
              merged = true;
              break;
            }
          }
        }
        if (merged) continue;
        const next = Math.min(to, (Math.floor(pos / this.base) + 1) * this.base);
        this._addRawRange(out, pos, Math.max(pos + 1, next));
        pos = Math.max(pos + 1, next);
      }
      return out;
    }

    metrics(from, to) {
      return accResult(this.summarizeExact(from, to, this._queryB));
    }

    /** Return the first absolute pair containing each exact current extreme. */
    currentExtremaIndices(from, to) {
      from = Math.max(this.startAbs, Math.ceil(from));
      to = Math.min(this.endAbs, Math.ceil(to));
      if (to <= from) return { minIndex: null, maxIndex: null };
      const whole = this.summarizeExact(from, to, this._queryB);
      const minI = whole.minI;
      const maxI = whole.maxI;
      const firstWith = (target, isMax) => {
        let lo = from;
        let hi = to - 1;
        while (lo < hi) {
          const mid = Math.floor((lo + hi) / 2);
          const prefix = this.summarizeExact(from, mid + 1, this._queryB);
          const hasTarget = isMax ? prefix.maxI === target : prefix.minI === target;
          if (hasTarget) hi = mid;
          else lo = mid + 1;
        }
        return lo;
      };
      return {
        minIndex: firstWith(minI, false),
        maxIndex: firstWith(maxI, true),
      };
    }

    /**
     * Pixel-column decimation. Raw samples are read while they are cheaper than
     * an envelope lookup; on large spans only summary buckets are touched.
     */
    buildColumns(from, to, columns) {
      from = Math.max(this.startAbs, Math.floor(from));
      to = Math.min(this.endAbs, Math.ceil(to));
      columns = Math.max(1, columns | 0);
      const span = Math.max(1, to - from);
      const step = span / columns;
      const out = {
        columns,
        from,
        to,
        step,
        raw: step <= this.base,
        level: -1,
        count: new Uint32Array(columns),
        minU: new Int32Array(columns),
        maxU: new Int32Array(columns),
        minI: new Int32Array(columns),
        maxI: new Int32Array(columns),
        meanU: new Float64Array(columns),
        meanI: new Float64Array(columns),
        sumU: new Float64Array(columns),
        sumI: new Float64Array(columns),
        dioOr: new Uint8Array(columns),
        dioAnd: new Uint8Array(columns),
        dioChanges: new Uint32Array(columns),
        dioChangedMask: new Uint8Array(columns),
        dioExact: step <= 1 ? new Uint8Array(columns) : null,
        dioExactValid: step <= 1 ? new Uint8Array(columns) : null,
      };
      out.minU.fill(0x7FFFFFFF);
      out.maxU.fill(-0x7FFFFFFF);
      out.minI.fill(0x7FFFFFFF);
      out.maxI.fill(-0x7FFFFFFF);
      out.dioAnd.fill(255);
      if (to <= from) return out;

      if (step <= this.base) {
        this._buildRawColumns(out, from, to);
      } else {
        let lev = 0;
        while (lev + 1 < this.levels.length && this.levels[lev + 1].bucketPairs <= step) lev++;
        out.level = lev;
        this._buildSummaryColumns(out, from, to, lev);
      }
      return out;
    }

    _buildRawColumns(out, from, to) {
      const cols = out.columns;
      const step = out.step;
      const lastDio = new Uint8Array(cols);
      const raw = this.raw;
      let slot = this._slotOfAbs(from);
      for (let k = from; k < to; k++) {
        const p = slot * RAW_BYTES_PER_PAIR;
        const u = raw[p] | (raw[p + 1] << 8) | (raw[p + 2] << 16);
        const i = signed24(raw[p + 3] | (raw[p + 4] << 8) | (raw[p + 5] << 16));
        const d = raw[p + 6];
        const c0 = Math.min(cols - 1, Math.max(0, Math.floor((k - from) / step)));
        const c1 = Math.min(cols - 1, Math.max(c0,
          Math.floor((k + 1 - from) / step - 1e-10)));
        for (let c = c0; c <= c1; c++) {
          const n = out.count[c];
          if (n === 0) {
            out.minU[c] = u; out.maxU[c] = u;
            out.minI[c] = i; out.maxI[c] = i;
            out.dioOr[c] = d; out.dioAnd[c] = d;
          } else {
            if (u < out.minU[c]) out.minU[c] = u;
            if (u > out.maxU[c]) out.maxU[c] = u;
            if (i < out.minI[c]) out.minI[c] = i;
            if (i > out.maxI[c]) out.maxI[c] = i;
            out.dioOr[c] |= d;
            out.dioAnd[c] &= d;
            if (lastDio[c] !== d) {
              out.dioChanges[c]++;
              out.dioChangedMask[c] |= (lastDio[c] ^ d);
            }
          }
          out.sumU[c] += u;
          out.sumI[c] += i;
          out.count[c] = n + 1;
          lastDio[c] = d;
          if (out.dioExact) {
            out.dioExact[c] = d;
            out.dioExactValid[c] = 1;
          }
        }
        slot = this._advance(slot);
      }
      for (let c = 0; c < cols; c++) {
        if (out.count[c]) {
          out.meanU[c] = out.sumU[c] / out.count[c];
          out.meanI[c] = out.sumI[c] / out.count[c];
        }
      }
    }

    _buildSummaryColumns(out, from, to, levelIndex) {
      const bw = this.levels[levelIndex].bucketPairs;
      const bucket = this._bucketA;
      const acc = this._columnAcc;
      const raw = this._rawAcc;
      for (let c = 0; c < out.columns; c++) {
        const a = Math.max(from, Math.floor(from + c * out.step));
        let b = Math.min(to, Math.floor(from + (c + 1) * out.step));
        if (c === out.columns - 1) b = to;
        if (b <= a) continue;
        resetAcc(acc);
        const firstBucket = Math.floor(a / bw);
        const lastBucket = Math.floor((b - 1) / bw);
        for (let bi = firstBucket; bi <= lastBucket; bi++) {
          const bs = bi * bw;
          const be = bs + bw;
          const lo = Math.max(a, bs, this.startAbs);
          const hi = Math.min(b, be, this.endAbs);
          if (hi <= lo) continue;
          const full = bs >= this.startAbs && be <= this.endAbs
            ? this._readBucket(levelIndex, bi, bucket)
            : null;
          if (full) {
            accAddBucket(acc, bucket);
          } else {
            resetAcc(raw);
            this._addRawRange(raw, lo, hi);
            accAddBucket(acc, raw);
          }
        }
        if (!acc.pairs) continue;
        out.count[c] = acc.pairs;
        out.minU[c] = acc.minU; out.maxU[c] = acc.maxU;
        out.minI[c] = acc.minI; out.maxI[c] = acc.maxI;
        out.sumU[c] = acc.sumU; out.sumI[c] = acc.sumI;
        out.meanU[c] = acc.sumU / acc.pairs;
        out.meanI[c] = acc.sumI / acc.pairs;
        out.dioOr[c] = acc.dioOr; out.dioAnd[c] = acc.dioAnd;
        out.dioChanges[c] = acc.dioChanges;
        out.dioChangedMask[c] = acc.dioChangedMask;
      }
    }

    /** Two chronological views over raw 7-byte records, suitable for Blob. */
    rawParts() {
      if (!this.count) return [];
      const first = this.startSlot * RAW_BYTES_PER_PAIR;
      const n = this.count * RAW_BYTES_PER_PAIR;
      if (first + n <= this.raw.length) return [this.raw.subarray(first, first + n)];
      const cut = this.raw.length - first;
      return [this.raw.subarray(first), this.raw.subarray(0, n - cut)];
    }
  }

  /** Bounded UART packet/byte log. Metadata and payload have independent caps. */
  class UartLog {
    constructor(maxBytes = 16 * 1024 * 1024, maxPackets = 100000) {
      this.maxBytes = Math.max(1024, maxBytes | 0);
      this.maxPackets = Math.max(16, maxPackets | 0);
      this.data = new Uint8Array(this.maxBytes);
      this.abs = new Float64Array(this.maxPackets);
      this.time = new Float64Array(this.maxPackets);
      this.offset = new Float64Array(this.maxPackets);
      this.length = new Uint32Array(this.maxPackets);
      this.flags = new Uint8Array(this.maxPackets);
      this.head = 0;
      this.count = 0;
      this.usedBytes = 0;
      this.totalBytes = 0;
      this.totalPackets = 0;
      this.droppedPackets = 0;
      this.droppedBytes = 0;
    }

    get bytesUsed() {
      return this.usedBytes;
    }

    _dropOldest() {
      if (!this.count) return;
      const len = this.length[this.head];
      this.droppedPackets++;
      this.droppedBytes += len;
      this.usedBytes -= len;
      this.head = (this.head + 1) % this.maxPackets;
      this.count--;
    }

    append(abs, timeSeconds, bytes, flags = 0) {
      let src = bytes;
      let truncated = false;
      if (src.length > this.maxBytes) {
        src = src.subarray(0, this.maxBytes);
        truncated = true;
      }
      const len = src.length;
      while (this.count && (this.count >= this.maxPackets || this.usedBytes + len > this.maxBytes)) {
        this._dropOldest();
      }
      if (len > this.maxBytes) throw new RangeError('UART packet exceeds log capacity');
      const at = this.totalBytes % this.maxBytes;
      const first = Math.min(len, this.maxBytes - at);
      this.data.set(src.subarray(0, first), at);
      if (first < len) this.data.set(src.subarray(first), 0);
      const tail = (this.head + this.count) % this.maxPackets;
      this.abs[tail] = abs;
      this.time[tail] = timeSeconds;
      this.offset[tail] = this.totalBytes;
      this.length[tail] = len;
      this.flags[tail] = flags | (truncated ? 1 : 0);
      this.count++;
      this.usedBytes += len;
      this.totalBytes += len;
      this.totalPackets++;
      return tail;
    }

    clear() {
      this.head = 0;
      this.count = 0;
      this.usedBytes = 0;
      this.totalBytes = 0;
      this.totalPackets = 0;
      this.droppedPackets = 0;
      this.droppedBytes = 0;
    }

    metaIndex(logical) {
      if (logical < 0 || logical >= this.count) return -1;
      return (this.head + logical) % this.maxPackets;
    }

    read(logical, copy = true) {
      const idx = this.metaIndex(logical);
      if (idx < 0) return null;
      const len = this.length[idx];
      const at = this.offset[idx] % this.maxBytes;
      const out = copy ? new Uint8Array(len) : null;
      if (!copy) {
        const first = Math.min(len, this.maxBytes - at);
        return first === len
          ? this.data.subarray(at, at + len)
          : [this.data.subarray(at), this.data.subarray(0, len - first)];
      }
      const first = Math.min(len, this.maxBytes - at);
      out.set(this.data.subarray(at, at + first), 0);
      if (first < len) out.set(this.data.subarray(0, len - first), first);
      return out;
    }

    /** First logical index whose abs >= value (append order is nondecreasing). */
    lowerBoundAbs(value) {
      let lo = 0;
      let hi = this.count;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const idx = this.metaIndex(mid);
        if (this.abs[idx] < value) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    }

    forEachInRange(fromAbs, toAbs, fn, maxVisit = 1000) {
      if (!this.count) return { total: 0, visited: 0 };
      const begin = this.lowerBoundAbs(fromAbs);
      const end = this.lowerBoundAbs(toAbs + 1);
      const total = Math.max(0, end - begin);
      if (!total) return { total: 0, visited: 0 };
      const stride = Math.max(1, Math.ceil(total / maxVisit));
      let visited = 0;
      for (let k = begin; k < end; k += stride) {
        const idx = this.metaIndex(k);
        fn(this.abs[idx], this.time[idx], k, idx, total);
        visited++;
      }
      return { total, visited };
    }
  }

  function defaultCalibration(shuntOhm = 0.33, shuntRangeMv = 163.84) {
    const shunt = Number(shuntOhm) > 0 ? Number(shuntOhm) : 0.33;
    const range = Number(shuntRangeMv) === 40.96 ? 40.96 : 163.84;
    const shuntMvPerCode = range / 0x800000;
    return {
      shunt_ohm: shunt,
      shunt_range_mv: range,
      k_bus_mv_per_code: 0.01220703125,
      k_shunt_mv_per_code: shuntMvPerCode,
      k_shunt_ma_per_code: shuntMvPerCode / shunt,
      shunt_full_scale_ma: range / shunt,
    };
  }

  function estimateStorage(pairCapacity) {
    const cap = Math.max(BASE, Math.ceil(pairCapacity / BASE) * BASE);
    let slots = 0;
    for (let bw = BASE; ; bw *= 2) {
      slots += Math.ceil(cap / bw) + 2;
      if (bw >= cap) break;
    }
    const summary = slots * 53;
    return {
      capacity: cap,
      rawBytes: cap * RAW_BYTES_PER_PAIR,
      summaryBytes: summary,
      totalBytes: cap * RAW_BYTES_PER_PAIR + summary,
    };
  }

  function bytesToHex(bytes, max = Infinity) {
    const n = Math.min(bytes.length, max);
    let s = '';
    for (let k = 0; k < n; k++) s += bytes[k].toString(16).padStart(2, '0');
    return s;
  }

  return {
    CMD,
    GROUP_BYTES,
    BASE,
    RAW_BYTES_PER_PAIR,
    MAX_TRIGGER_PAIRS,
    signed24,
    decodeStatus,
    hasUartCapability,
    validUartBaud,
    encodeUartCfg,
    checkUartCfgReply,
    createUtf8StreamDecoder,
    StreamParser,
    RingStore,
    UartLog,
    makeAcc,
    resetAcc,
    accAddSample,
    accAddBucket,
    accResult,
    defaultCalibration,
    estimateStorage,
    bytesToHex,
    now,
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = PPCore;
