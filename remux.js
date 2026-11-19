// MPEG-TS → MP4 remuxer (no re-encoding, no quality loss). No dependencies.
//
// Handles H.264 video + AAC (ADTS) audio, which covers the vast majority of
// HLS streams. Writes a regular (non-fragmented) MP4: ftyp, then one mdat that
// samples are streamed into as segments arrive, then moov with the sample
// tables at the end. Finally the mdat size in the header is patched in place.

const VIDEO_H264 = 0x1b;
const AUDIO_AAC = 0x0f;
// Audio/video stream types we can't convert. Anything else (ID3, SCTE-35, ...) is ignored.
const UNSUPPORTED = {
  0x01: 'MPEG-1 video', 0x02: 'MPEG-2 video', 0x03: 'MP3', 0x04: 'MP3', 0x10: 'MPEG-4 video',
  0x11: 'AAC-LATM', 0x24: 'HEVC', 0x42: 'AVS', 0x81: 'AC-3', 0x87: 'E-AC-3', 0xea: 'VC-1',
};
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

// ---------------------------------------------------------------------------
// MPEG-TS parsing
// ---------------------------------------------------------------------------

// Iterate 188-byte TS packets: cb({ o, pid, pusi, payload }) where payload is
// the offset of the packet payload. Return true from cb to stop.
function eachTsPacket(u8, cb) {
  for (let o = 0; o + 188 <= u8.length; o += 188) {
    if (u8[o] !== 0x47) {
      const n = u8.indexOf(0x47, o + 1);
      if (n < 0) break;
      o = n - 188; // loop increment lands on n
      continue;
    }
    const afc = (u8[o + 3] >> 4) & 3;
    if (afc === 2 || afc === 0) continue; // no payload
    let payload = o + 4;
    if (afc === 3) payload += 1 + u8[payload];
    if (payload >= o + 188) continue;
    const pid = ((u8[o + 1] & 0x1f) << 8) | u8[o + 2];
    if (cb({ o, pid, pusi: !!(u8[o + 1] & 0x40), payload })) return;
  }
}

// PSI section helpers. `p` points at the pointer_field.
function psiSection(u8, o, payload) {
  const p = payload + 1 + u8[payload];
  if (p + 12 > o + 188) return null;
  const secLen = ((u8[p + 1] & 0x0f) << 8) | u8[p + 2];
  return { p, end: Math.min(p + 3 + secLen - 4, o + 188) };
}

function patPmtPid(u8, s) {
  for (let q = s.p + 8; q + 4 <= s.end; q += 4) {
    if (((u8[q] << 8) | u8[q + 1]) !== 0) return ((u8[q + 2] & 0x1f) << 8) | u8[q + 3];
  }
  return null;
}

function pmtStreams(u8, s, into) {
  const progInfoLen = ((u8[s.p + 10] & 0x0f) << 8) | u8[s.p + 11];
  for (let q = s.p + 12 + progInfoLen; q + 5 <= s.end; ) {
    into.set(((u8[q + 1] & 0x1f) << 8) | u8[q + 2], u8[q]);
    q += 5 + (((u8[q + 3] & 0x0f) << 8) | u8[q + 4]);
  }
  return into;
}

// Map(pid -> stream type) from a segment's PAT/PMT.
function tsStreams(u8) {
  const streams = new Map();
  let pmtPid = null;
  eachTsPacket(u8, ({ o, pid, pusi, payload }) => {
    if (!pusi) return false;
    if (pid === 0 && pmtPid === null) {
      const s = psiSection(u8, o, payload);
      if (s) pmtPid = patPmtPid(u8, s);
    } else if (pmtPid !== null && pid === pmtPid) {
      const s = psiSection(u8, o, payload);
      if (s) pmtStreams(u8, s, streams);
      return true;
    }
    return false;
  });
  return streams;
}

const tsStreamTypes = (u8) => new Set(tsStreams(u8).values());

const readTs = (b, i) =>
  (b[i] & 0x0e) * 536870912 + ((b[i + 1] << 22) | ((b[i + 2] & 0xfe) << 14) | (b[i + 3] << 7) | (b[i + 4] >> 1));

function parsePes(data) {
  if (data.length < 9 || data[0] !== 0 || data[1] !== 0 || data[2] !== 1) return null;
  const flags = data[7];
  const hdrLen = data[8];
  let pts = null;
  let dts = null;
  if (flags & 0x80) pts = dts = readTs(data, 9);
  if (flags & 0x40) dts = readTs(data, 14);
  return { pts, dts, payload: data.subarray(9 + hdrLen) };
}

function concat(chunks, total) {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total ?? chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

// Streaming demuxer: push() TS bytes, get complete PES packets per stream.
class TsDemuxer {
  constructor(onPes) {
    this.onPes = onPes; // (type, pes) => void
    this.pmtPid = null;
    this.streams = new Map(); // pid -> type
    this.pending = new Map(); // pid -> { chunks, size }
    this.carry = null;
  }

  push(u8) {
    if (this.carry) {
      u8 = concat([this.carry, u8]);
      this.carry = null;
    }
    let last = 0;
    eachTsPacket(u8, ({ o, pid, pusi, payload }) => {
      last = o + 188;
      if (pid === 0 && pusi) {
        const s = psiSection(u8, o, payload);
        if (s) this.pmtPid = patPmtPid(u8, s) ?? this.pmtPid;
      } else if (pid === this.pmtPid && pusi) {
        const s = psiSection(u8, o, payload);
        if (s) pmtStreams(u8, s, this.streams);
      } else if (this.streams.has(pid)) {
        if (pusi) this.finish(pid);
        let p = this.pending.get(pid);
        if (!p) {
          if (!pusi) return false; // joined mid-PES
          this.pending.set(pid, (p = { chunks: [], size: 0 }));
        }
        const chunk = u8.slice(payload, o + 188);
        p.chunks.push(chunk);
        p.size += chunk.length;
      }
      return false;
    });
    if (last < u8.length && u8.length - last < 188) this.carry = u8.slice(last);
  }

  finish(pid) {
    const p = this.pending.get(pid);
    if (!p) return;
    this.pending.delete(pid);
    const pes = parsePes(concat(p.chunks, p.size));
    if (pes) this.onPes(this.streams.get(pid), pes);
  }

  flush() {
    for (const pid of [...this.pending.keys()]) this.finish(pid);
  }
}

// ---------------------------------------------------------------------------
// H.264 / AAC bitstream helpers
// ---------------------------------------------------------------------------

// Trailing zero bytes of a NAL belong to the next 4-byte start code.
function trimZeros(n) {
  let e = n.length;
  while (e > 0 && n[e - 1] === 0) e--;
  return n.subarray(0, e);
}

class BitReader {
  constructor(bytes) {
    // Remove emulation-prevention bytes (00 00 03 -> 00 00).
    const out = [];
    for (let i = 0; i < bytes.length; i++) {
      if (i >= 2 && bytes[i] === 3 && bytes[i - 1] === 0 && bytes[i - 2] === 0) continue;
      out.push(bytes[i]);
    }
    this.b = out;
    this.pos = 0;
  }
  bit() {
    const v = (this.b[this.pos >> 3] >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return v;
  }
  bits(n) {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 2 + this.bit();
    return v;
  }
  ue() {
    let z = 0;
    while (this.bit() === 0 && z < 32) z++;
    return 2 ** z - 1 + this.bits(z);
  }
  se() {
    const k = this.ue();
    return k & 1 ? (k + 1) / 2 : -k / 2;
  }
}

function parseSps(sps) {
  const r = new BitReader(sps);
  r.bits(8); // NAL header
  const profile = r.bits(8);
  r.bits(16); // constraint flags + level
  r.ue(); // seq_parameter_set_id
  let chroma = 1;
  let depthLuma = 0;
  let depthChroma = 0;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    chroma = r.ue();
    if (chroma === 3) r.bit();
    depthLuma = r.ue();
    depthChroma = r.ue();
    r.bit();
    if (r.bit()) {
      for (let i = 0; i < (chroma === 3 ? 12 : 8); i++) {
        if (!r.bit()) continue;
        let last = 8;
        let next = 8;
        for (let j = 0; j < (i < 6 ? 16 : 64); j++) {
          if (next !== 0) next = (last + r.se() + 256) % 256;
          last = next === 0 ? last : next;
        }
      }
    }
  }
  r.ue(); // log2_max_frame_num_minus4
  const pocType = r.ue();
  if (pocType === 0) r.ue();
  else if (pocType === 1) {
    r.bit();
    r.se();
    r.se();
    const n = r.ue();
    for (let i = 0; i < n; i++) r.se();
  }
  r.ue(); // max_num_ref_frames
  r.bit();
  const wMbs = r.ue() + 1;
  const hMaps = r.ue() + 1;
  const frameMbsOnly = r.bit();
  if (!frameMbsOnly) r.bit();
  r.bit();
  let cl = 0, cr = 0, ct = 0, cb = 0;
  if (r.bit()) {
    cl = r.ue();
    cr = r.ue();
    ct = r.ue();
    cb = r.ue();
  }
  const cropX = chroma === 0 || chroma === 3 ? 1 : 2;
  const cropY = (chroma === 1 ? 2 : 1) * (2 - frameMbsOnly);
  return {
    width: wMbs * 16 - (cl + cr) * cropX,
    height: (2 - frameMbsOnly) * hMaps * 16 - (ct + cb) * cropY,
    profile,
    chroma,
    depthLuma,
    depthChroma,
  };
}

// ---------------------------------------------------------------------------
// MP4 box writer
// ---------------------------------------------------------------------------

class ByteWriter {
  constructor(n = 4096) {
    this.b = new Uint8Array(n);
    this.v = new DataView(this.b.buffer);
    this.n = 0;
  }
  ensure(k) {
    if (this.n + k <= this.b.length) return;
    let m = this.b.length * 2;
    while (m < this.n + k) m *= 2;
    const nb = new Uint8Array(m);
    nb.set(this.b.subarray(0, this.n));
    this.b = nb;
    this.v = new DataView(nb.buffer);
  }
  u8(x) { this.ensure(1); this.b[this.n++] = x & 0xff; return this; }
  u16(x) { this.ensure(2); this.v.setUint16(this.n, x & 0xffff); this.n += 2; return this; }
  u32(x) { this.ensure(4); this.v.setUint32(this.n, x >>> 0); this.n += 4; return this; }
  u64(x) { return this.u32(Math.floor(x / 2 ** 32)).u32(x % 2 ** 32); }
  bytes(a) { this.ensure(a.length); this.b.set(a, this.n); this.n += a.length; return this; }
  str(s) { for (const c of s) this.u8(c.charCodeAt(0)); return this; }
  zeros(k) { for (let i = 0; i < k; i++) this.u8(0); return this; }
  box(type, fn) {
    const start = this.n;
    this.u32(0).str(type);
    fn(this);
    this.v.setUint32(start, this.n - start);
    return this;
  }
  full(type, version, flags, fn) {
    return this.box(type, (w) => {
      w.u8(version).u8(flags >> 16).u8(flags >> 8).u8(flags);
      fn(w);
    });
  }
  out() { return this.b.slice(0, this.n); }
}

const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
const MOVIE_TIMESCALE = 1000;
const BIG = 0xffffffff;

// Time-ish fields: version 1 (64-bit) only when needed.
function writeTimes(w, version, timescale, duration) {
  if (version) w.u64(0).u64(0).u32(timescale).u64(duration);
  else w.u32(0).u32(0).u32(timescale).u32(duration);
}

function runs(values) {
  const out = [];
  for (const v of values) {
    const last = out[out.length - 1];
    if (last && last[1] === v) last[0]++;
    else out.push([1, v]);
  }
  return out;
}

function esDescriptor(asc) {
  const desc = (tag, body) => [tag, body.length, ...body];
  const dsi = desc(0x05, [...asc]);
  const dcd = desc(0x04, [0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...dsi]);
  return new Uint8Array(desc(0x03, [0, 1, 0, ...dcd, ...desc(0x06, [0x02])]));
}

function writeTrak(w, t, movieDuration) {
  const mediaDur = t.mediaDuration;
  const toMovie = (x) => Math.round((x * MOVIE_TIMESCALE) / t.timescale);
  w.box('trak', (w) => {
    const v = movieDuration > BIG ? 1 : 0;
    w.full('tkhd', v, 3, (w) => {
      if (v) w.u64(0).u64(0).u32(t.id).u32(0).u64(toMovie(mediaDur) + t.delayMovie);
      else w.u32(0).u32(0).u32(t.id).u32(0).u32(toMovie(mediaDur) + t.delayMovie);
      w.u32(0).u32(0).u16(0).u16(0).u16(t.kind === 'audio' ? 0x0100 : 0).u16(0);
      MATRIX.forEach((x) => w.u32(x));
      w.u32((t.width || 0) * 65536).u32((t.height || 0) * 65536);
    });
    w.box('edts', (w) =>
      w.full('elst', 0, 0, (w) => {
        const entries = [];
        if (t.delayMovie > 0) entries.push([t.delayMovie, -1]);
        entries.push([toMovie(mediaDur), t.mediaStart]);
        w.u32(entries.length);
        for (const [d, m] of entries) w.u32(d).u32(m < 0 ? BIG : m).u16(1).u16(0);
      })
    );
    w.box('mdia', (w) => {
      const mv = mediaDur > BIG ? 1 : 0;
      w.full('mdhd', mv, 0, (w) => {
        writeTimes(w, mv, t.timescale, mediaDur);
        w.u16(0x55c4).u16(0); // language "und"
      });
      w.full('hdlr', 0, 0, (w) => {
        w.u32(0).str(t.kind === 'audio' ? 'soun' : 'vide').zeros(12);
        w.str(t.kind === 'audio' ? 'SoundHandler' : 'VideoHandler').u8(0);
      });
      w.box('minf', (w) => {
        if (t.kind === 'audio') w.full('smhd', 0, 0, (w) => w.u16(0).u16(0));
        else w.full('vmhd', 0, 1, (w) => w.u16(0).u16(0).u16(0).u16(0));
        w.box('dinf', (w) => w.full('dref', 0, 0, (w) => w.u32(1).full('url ', 0, 1, () => {})));
        w.box('stbl', (w) => {
          w.full('stsd', 0, 0, (w) => {
            w.u32(1);
            if (t.kind === 'audio') {
              w.box('mp4a', (w) => {
                w.zeros(6).u16(1).u32(0).u32(0).u16(t.channels).u16(16).u16(0).u16(0).u32((t.timescale & 0xffff) * 65536);
                w.full('esds', 0, 0, (w) => w.bytes(esDescriptor(t.asc)));
              });
            } else {
              w.box('avc1', (w) => {
                w.zeros(6).u16(1).u16(0).u16(0).zeros(12).u16(t.width).u16(t.height);
                w.u32(0x00480000).u32(0x00480000).u32(0).u16(1).zeros(32).u16(0x18).u16(0xffff);
                w.box('avcC', (w) => {
                  const { sps, pps, info } = t;
                  w.u8(1).u8(sps[1]).u8(sps[2]).u8(sps[3]).u8(0xff).u8(0xe1).u16(sps.length).bytes(sps);
                  w.u8(1).u16(pps.length).bytes(pps);
                  if ([100, 110, 122, 144].includes(info.profile)) {
                    w.u8(0xfc | info.chroma).u8(0xf8 | info.depthLuma).u8(0xf8 | info.depthChroma).u8(0);
                  }
                });
              });
            }
          });
          const sttsRuns = runs(t.durations);
          w.full('stts', 0, 0, (w) => {
            w.u32(sttsRuns.length);
            for (const [c, d] of sttsRuns) w.u32(c).u32(d);
          });
          if (t.ctts && t.ctts.some((x) => x !== 0)) {
            const cttsRuns = runs(t.ctts);
            w.full('ctts', 0, 0, (w) => {
              w.u32(cttsRuns.length);
              for (const [c, d] of cttsRuns) w.u32(c).u32(d);
            });
          }
          if (t.keys && t.keys.length < t.sizes.length) {
            w.full('stss', 0, 0, (w) => {
              w.u32(t.keys.length);
              for (const k of t.keys) w.u32(k);
            });
          }
          w.full('stsc', 0, 0, (w) => w.u32(1).u32(1).u32(1).u32(1));
          w.full('stsz', 0, 0, (w) => {
            w.u32(0).u32(t.sizes.length);
            for (const s of t.sizes) w.u32(s);
          });
          w.full('co64', 0, 0, (w) => {
            w.u32(t.offsets.length);
            for (const o of t.offsets) w.u64(o);
          });
        });
      });
    });
  });
}

// ---------------------------------------------------------------------------
// The remuxer
// ---------------------------------------------------------------------------

// Timestamps on the 90 kHz clock jump at 33-bit wraparound and at HLS
// discontinuities; keep them monotonic by re-basing on big jumps.
function makeClock() {
  let offset = 0;
  let last = null;
  let lastDur = 3000;
  return (t, expectedDur) => {
    if (last !== null) {
      const diff = t + offset - last;
      if (diff <= 0 || diff > 10 * 90000) offset = last + (expectedDur || lastDur) - t;
      else lastDur = diff;
    }
    last = t + offset;
    return offset;
  };
}

class Remuxer {
  constructor(emit) {
    this.emit = emit; // (Uint8Array) => void, called with file bytes in order
    this.pos = 0;
    this.started = false;
    this.video = { kind: 'video', sizes: [], offsets: [], dts: [], cts: [], keys: [], sps: null, pps: null, clock: makeClock(), au: null, auPes: null, usesAud: false, tail: null };
    this.audio = { kind: 'audio', sizes: [], offsets: [], asc: null, timescale: 0, channels: 0, firstPts: null, leftover: null };
    this.demux = new TsDemuxer((type, pes) => {
      if (type === VIDEO_H264) this.onVideo(pes);
      else if (type === AUDIO_AAC) this.onAudio(pes);
    });
  }

  out(bytes) {
    if (!this.started) {
      this.started = true;
      const ftyp = new ByteWriter(32).box('ftyp', (w) => w.str('isom').u32(0x200).str('isomiso2avc1mp41')).out();
      // Emitted separately so the sink can overwrite exactly this write later.
      const mdat = new ByteWriter(16).u32(1).str('mdat').u64(0).out(); // 64-bit size, patched at the end
      this.emit(ftyp);
      this.mdatPos = ftyp.length;
      this.emit(mdat);
      this.pos = ftyp.length + mdat.length;
    }
    this.emit(bytes);
    const at = this.pos;
    this.pos += bytes.length;
    return at;
  }

  // The video elementary stream is treated as one continuous byte stream:
  // PES packets may split NAL units and frames anywhere. Each NAL remembers the
  // PES its start code appeared in; the last NAL of a PES stays open (v.tail)
  // until the next start code shows up.
  onVideo(pes) {
    const v = this.video;
    let data = pes.payload;
    let tailLen = 0;
    let tailPes = null;
    if (v.tail) {
      data = concat([v.tail.bytes, pes.payload]);
      tailLen = v.tail.bytes.length;
      tailPes = v.tail.pes;
      v.tail = null;
    }
    const starts = [];
    for (let i = 0; i + 2 < data.length; i++) {
      if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
        starts.push(i + 3);
        i += 2;
      }
    }
    if (!starts.length) {
      if (tailPes) v.tail = { bytes: data, pes: tailPes };
      return;
    }
    for (let k = 0; k < starts.length; k++) {
      const s = starts[k];
      const owner = s - 3 < tailLen ? tailPes : pes;
      if (k + 1 < starts.length) this.onNal(trimZeros(data.subarray(s, starts[k + 1] - 3)), owner);
      else v.tail = { bytes: data.slice(s - 3), pes: owner }; // keep the start code
    }
  }

  flushVideo() {
    const v = this.video;
    if (v.tail) this.onNal(trimZeros(v.tail.bytes.subarray(3)), v.tail.pes);
    v.tail = null;
    this.finishAu();
  }

  // Frame boundaries: access unit delimiters (NAL 9) when the stream has them,
  // otherwise one PES = one frame. A frame takes the timestamps of the PES its
  // first NAL started in (only the first frame per PES; later ones are extrapolated).
  onNal(nal, pes) {
    const v = this.video;
    if (!nal.length) return;
    const type = nal[0] & 0x1f;
    if (type === 9) v.usesAud = true;
    const boundary = v.usesAud ? type === 9 : pes !== v.auPes;
    if (boundary || !v.au) {
      this.finishAu();
      v.au = { nals: [], pts: pes.used ? null : pes.pts, dts: pes.used ? null : pes.dts };
      pes.used = true;
      v.auPes = pes;
    }
    if (type === 9) return;
    if (type === 7) {
      if (!v.sps) v.sps = nal.slice();
    } else if (type === 8) {
      if (!v.pps) v.pps = nal.slice();
    } else {
      v.au.nals.push(nal);
    }
  }

  finishAu() {
    const v = this.video;
    const au = v.au;
    v.au = null;
    if (!au) return;
    const parts = au.nals;
    const key = parts.some((n) => (n[0] & 0x1f) === 5);
    if (!parts.some((n) => (n[0] & 0x1f) === 1 || (n[0] & 0x1f) === 5)) return; // no picture
    if (!v.sizes.length && !key) return; // start on a keyframe
    const w = new ByteWriter(parts.reduce((s, n) => s + n.length + 4, 0));
    for (const n of parts) w.u32(n.length).bytes(n);
    const bytes = w.out();

    const lastDts = v.dts.length ? v.dts[v.dts.length - 1] : null;
    const lastDur = v.dts.length > 1 ? lastDts - v.dts[v.dts.length - 2] : 3000;
    let dts, pts;
    if (au.dts === null) {
      // Second frame inside one PES: extrapolate (already on the adjusted clock).
      dts = lastDts === null ? 0 : lastDts + lastDur;
      pts = dts;
    } else {
      const off = v.clock(au.dts);
      dts = au.dts + off;
      pts = (au.pts ?? au.dts) + off;
    }
    v.offsets.push(this.out(bytes));
    v.sizes.push(bytes.length);
    v.dts.push(dts);
    v.cts.push(pts - dts);
    if (key) v.keys.push(v.sizes.length);
  }

  onAudio(pes) {
    const a = this.audio;
    let b = pes.payload;
    if (a.leftover) {
      b = concat([a.leftover, b]);
      a.leftover = null;
    }
    let i = 0;
    while (i + 7 <= b.length) {
      if (b[i] !== 0xff || (b[i + 1] & 0xf6) !== 0xf0) {
        i++;
        continue;
      }
      const hdr = b[i + 1] & 1 ? 7 : 9;
      const len = ((b[i + 3] & 3) << 11) | (b[i + 4] << 3) | (b[i + 5] >> 5);
      if (len < hdr) {
        i++;
        continue;
      }
      if (i + len > b.length) break;
      if (!a.asc) {
        const profile = ((b[i + 2] >> 6) & 3) + 1;
        const sfi = (b[i + 2] >> 2) & 0xf;
        a.channels = ((b[i + 2] & 1) << 2) | (b[i + 3] >> 6);
        a.timescale = AAC_RATES[sfi] || 44100;
        a.asc = [(profile << 3) | (sfi >> 1), ((sfi & 1) << 7) | (a.channels << 3)];
        if (pes.pts !== null) a.firstPts = pes.pts;
      }
      if (a.firstPts === null && pes.pts !== null) a.firstPts = pes.pts;
      const frame = b.slice(i + hdr, i + len);
      a.offsets.push(this.out(frame));
      a.sizes.push(frame.length);
      i += len;
    }
    if (i < b.length) a.leftover = b.slice(i);
  }

  push(u8) {
    this.demux.push(u8);
  }

  // Flush the demuxer and return the moov box plus the mdat header patch.
  finish() {
    this.demux.flush();
    this.flushVideo();
    const v = this.video;
    const a = this.audio;
    const tracks = [];
    const hasVideo = v.sizes.length > 0 && v.sps && v.pps;
    const hasAudio = a.sizes.length > 0;
    if (!hasVideo && !hasAudio) throw new Error('No H.264 video or AAC audio found in the stream');

    // Some encoders put a B-frame's PTS before its DTS (negative composition
    // offset). MP4 v0 ctts is unsigned, so shift every offset up by the most
    // negative one and start the edit list at the earliest presentation time.
    let ctsShift = 0;
    let videoMinPts = Infinity;
    if (hasVideo) {
      for (let i = 0; i < v.cts.length; i++) {
        ctsShift = Math.max(ctsShift, -v.cts[i]);
        videoMinPts = Math.min(videoMinPts, v.dts[i] + v.cts[i]);
      }
    }

    const starts = [];
    if (hasVideo) starts.push(videoMinPts);
    if (hasAudio && a.firstPts !== null) starts.push(a.firstPts);
    const t0 = Math.min(...starts);

    if (hasVideo) {
      const info = parseSps(v.sps);
      const durations = v.dts.map((d, i) => (i + 1 < v.dts.length ? v.dts[i + 1] - d : 0));
      if (durations.length > 1) durations[durations.length - 1] = durations[durations.length - 2];
      else durations[0] = 3000;
      tracks.push({
        ...v,
        id: tracks.length + 1,
        timescale: 90000,
        width: info.width,
        height: info.height,
        info,
        durations,
        ctts: v.cts.map((c) => c + ctsShift),
        mediaDuration: durations.reduce((s, d) => s + d, 0),
        // Media timeline starts at the first DTS; composition times are shifted by ctsShift.
        mediaStart: videoMinPts - v.dts[0] + ctsShift,
        delayMovie: Math.round(((videoMinPts - t0) * MOVIE_TIMESCALE) / 90000),
      });
    }
    if (hasAudio) {
      tracks.push({
        ...a,
        id: tracks.length + 1,
        durations: a.sizes.map(() => 1024),
        mediaDuration: a.sizes.length * 1024,
        mediaStart: 0,
        delayMovie: a.firstPts === null ? 0 : Math.round(((a.firstPts - t0) * MOVIE_TIMESCALE) / 90000),
      });
    }

    const movieDuration = Math.max(...tracks.map((t) => Math.round((t.mediaDuration * MOVIE_TIMESCALE) / t.timescale) + t.delayMovie));
    const w = new ByteWriter(1 << 16);
    w.box('moov', (w) => {
      const mv = movieDuration > BIG ? 1 : 0;
      w.full('mvhd', mv, 0, (w) => {
        writeTimes(w, mv, MOVIE_TIMESCALE, movieDuration);
        w.u32(0x00010000).u16(0x0100).u16(0).u32(0).u32(0);
        MATRIX.forEach((x) => w.u32(x));
        w.zeros(24).u32(tracks.length + 1);
      });
      for (const t of tracks) writeTrak(w, t, movieDuration);
    });

    const mdatSize = this.pos - this.mdatPos;
    const hdr = new ByteWriter(16);
    hdr.u32(1).str('mdat').u64(mdatSize);
    return {
      moov: w.out(),
      mdatPos: this.mdatPos,
      mdatHeader: hdr.out(),
      duration: movieDuration / MOVIE_TIMESCALE,
      video: hasVideo ? { width: tracks[0].width, height: tracks[0].height, frames: v.sizes.length } : null,
      audio: hasAudio ? { rate: a.timescale, channels: a.channels, frames: a.sizes.length } : null,
    };
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// Returns { ok: true } or { ok: false, reason } for the first TS segment.
function checkRemuxable(u8) {
  const types = tsStreamTypes(u8);
  if (!types.size) return { ok: false, reason: 'not an MPEG-TS stream' };
  const bad = [...types].filter((t) => UNSUPPORTED[t]).map((t) => UNSUPPORTED[t]);
  if (bad.length) return { ok: false, reason: 'uses ' + [...new Set(bad)].join(', ') };
  if (!types.has(VIDEO_H264) && !types.has(AUDIO_AAC)) return { ok: false, reason: 'no H.264 video or AAC audio' };
  try {
    const r = new Remuxer(() => {});
    r.push(u8);
    r.finish();
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

// Wraps a sink: feed decrypted TS segments in order, get an MP4 written out.
// The sink must support writeAt(position, bytes) for the final header patch.
function createMp4Writer(sink) {
  const pending = [];
  const r = new Remuxer((bytes) => pending.push(bytes));
  const drain = async () => {
    for (const chunk of pending.splice(0)) await sink.write(chunk);
  };
  return {
    label: sink.label,
    async write(u8) {
      r.push(u8);
      await drain();
    },
    async close() {
      const res = r.finish();
      await drain();
      await sink.write(res.moov);
      await sink.writeAt(res.mdatPos, res.mdatHeader);
      await sink.close();
      return res;
    },
    abort: () => sink.abort(),
  };
}

if (typeof module !== 'undefined') {
  module.exports = { tsStreamTypes, checkRemuxable, createMp4Writer, Remuxer, parseSps };
}
