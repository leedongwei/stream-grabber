// TS → MP4 remuxer tests on a synthetic stream (no real media needed).
// The stream is built here byte by byte: PAT/PMT, H.264 access units in PES
// packets (including one split mid-NAL across two PES), and ADTS AAC frames.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { tsStreamTypes, checkRemuxable, createMp4Writer, parseSps } = createRequire(import.meta.url)('../remux.js');

// --- Tiny MPEG-TS muxer ------------------------------------------------------

const PMT_PID = 0x1000;
const VIDEO_PID = 0x100;
const AUDIO_PID = 0x101;
const cc = new Map();

function packets(pid, payload) {
  const out = [];
  for (let off = 0, first = true; off < payload.length || first; first = false) {
    const chunk = payload.subarray(off, off + 184);
    off += chunk.length;
    const counter = cc.get(pid) ?? 0;
    cc.set(pid, (counter + 1) & 15);
    const pkt = new Uint8Array(188).fill(0xff);
    pkt[0] = 0x47;
    pkt[1] = (first ? 0x40 : 0) | (pid >> 8);
    pkt[2] = pid & 0xff;
    if (chunk.length === 184) {
      pkt[3] = 0x10 | counter;
      pkt.set(chunk, 4);
    } else {
      // Pad with an adaptation field so the payload ends exactly at the packet end.
      pkt[3] = 0x30 | counter;
      pkt[4] = 183 - chunk.length;
      if (pkt[4] > 0) pkt[5] = 0x00;
      pkt.set(chunk, 188 - chunk.length);
    }
    out.push(pkt);
  }
  return out;
}

const psi = (section) => new Uint8Array([0, ...section, 0, 0, 0, 0]); // pointer field + section + fake CRC
const pat = () => packets(0, psi([0x00, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xe0 | (PMT_PID >> 8), PMT_PID & 0xff]));
function pmt(streams) {
  const es = streams.flatMap(([type, pid]) => [type, 0xe0 | (pid >> 8), pid & 0xff, 0xf0, 0]);
  return packets(PMT_PID, psi([0x02, 0xb0, 13 + es.length, 0, 1, 0xc1, 0, 0, 0xe1, 0x00, 0xf0, 0, ...es]));
}

function ts5(prefix, t) {
  return [(prefix << 4) | ((t >> 29) & 0x0e) | 1, (t >> 22) & 0xff, ((t >> 14) & 0xfe) | 1, (t >> 7) & 0xff, ((t << 1) & 0xfe) | 1];
}
function pes(streamId, payload, pts, dts = pts) {
  const hdr = dts !== pts ? [0x80, 0xc0, 10, ...ts5(3, pts), ...ts5(1, dts)] : [0x80, 0x80, 5, ...ts5(2, pts)];
  return new Uint8Array([0, 0, 1, streamId, 0, 0, ...hdr, ...payload]);
}

// --- Synthetic H.264 / AAC ---------------------------------------------------

const hex = (h) => Uint8Array.from(h.match(/../g), (b) => parseInt(b, 16));
const SPS = hex('274d4015a9183213fde00d418041adb0ad7bdf01'); // Main profile, 400x300
const PPS = hex('28de0988');
const nal = (header, n) => new Uint8Array([header, ...Array.from({ length: n }, (_, i) => 0x11 + (i % 200))]);
const annexB = (...nals) => new Uint8Array(nals.flatMap((n) => [0, 0, 0, 1, ...n]));
const AUD = new Uint8Array([0x09, 0xf0]);

function adts(n) {
  const len = 7 + n;
  // LC profile, 44.1 kHz (index 4), 2 channels, no CRC
  return new Uint8Array([0xff, 0xf1, 0x50, 0x80 | (len >> 11), (len >> 3) & 0xff, ((len & 7) << 5) | 0x1f, 0xfc, ...new Array(n).fill(0x21)]);
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, (o += p.length) - p.length);
  return out;
}

// --- MP4 inspection ----------------------------------------------------------

function boxes(b, start = 0, end = b.length) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out = [];
  for (let o = start; o + 8 <= end; ) {
    let size = dv.getUint32(o);
    const type = String.fromCharCode(...b.subarray(o + 4, o + 8));
    if (size === 1) size = Number(dv.getBigUint64(o + 8));
    out.push({ type, start: o, size, body: b.subarray(o + 8, o + size) });
    o += size;
  }
  return out;
}
const child = (box, path) =>
  path.split('/').reduce((b, t) => b && boxes(b.body, ['stsd'].includes(b.type) ? 8 : 0).find((x) => x.type === t), box);
const u32 = (b, o) => new DataView(b.buffer, b.byteOffset).getUint32(o);
const table = (box, entry = 8) => Array.from({ length: u32(box.body, 4) }, (_, i) => box.body.subarray(8 + i * entry, 8 + (i + 1) * entry));

async function remux(segments) {
  const parts = [];
  const sink = {
    label: 'test',
    write: (u8) => parts.push(u8),
    writeAt: (pos, u8) => {
      let o = 0;
      const i = parts.findIndex((p) => (o += p.length) - p.length === pos);
      parts[i] = u8;
    },
    close: async () => {},
    abort() {},
  };
  const w = createMp4Writer(sink);
  for (const s of segments) await w.write(s);
  await w.close();
  return concat(parts);
}

// I P B P B ... with B-frames presented before their decode time (negative
// composition offset), as in Apple's bipbop sample.
function videoFrames(n) {
  return Array.from({ length: n }, (_, i) => {
    const dts = i * 3000;
    const pts = i === 0 ? 0 : i % 2 ? dts + 3000 : dts - 3000;
    const nals = i === 0 ? [AUD, SPS, PPS, nal(0x65, 300)] : [AUD, nal(0x41, 120)];
    return { es: annexB(...nals), pts, dts, payloadNals: nals.filter((x) => ![7, 8, 9].includes(x[0] & 0x1f)) };
  });
}

function buildStream({ frames, splitFirst = false, audioFrames = 10 }) {
  const out = [...pat(), ...pmt([[0x1b, VIDEO_PID], [0x0f, AUDIO_PID]])];
  frames.forEach((f, i) => {
    if (splitFirst && i === 0) {
      // Frame 0 ends inside the next PES: cut its slice NAL in half.
      const cut = f.es.length - 100;
      out.push(...packets(VIDEO_PID, pes(0xe0, f.es.subarray(0, cut), f.pts, f.dts)));
      const next = frames[1];
      out.push(...packets(VIDEO_PID, pes(0xe0, concat([f.es.subarray(cut), next.es]), next.pts, next.dts)));
    } else if (!(splitFirst && i === 1)) {
      out.push(...packets(VIDEO_PID, pes(0xe0, f.es, f.pts, f.dts)));
    }
  });
  out.push(...packets(AUDIO_PID, pes(0xc0, concat(Array.from({ length: audioFrames }, () => adts(20))), 900)));
  return concat(out);
}

// --- Tests -------------------------------------------------------------------

test('SPS parsing gives the coded picture size', () => {
  const info = parseSps(SPS);
  assert.equal(info.width, 400);
  assert.equal(info.height, 300);
  assert.equal(info.profile, 77);
});

test('stream type detection and the remux pre-check', () => {
  const ok = concat([...pat(), ...pmt([[0x1b, VIDEO_PID], [0x0f, AUDIO_PID], [0x15, 0x102]])]);
  assert.deepEqual([...tsStreamTypes(ok)], [0x1b, 0x0f, 0x15]);
  assert.equal(checkRemuxable(buildStream({ frames: videoFrames(4) })).ok, true);
  assert.match(checkRemuxable(concat([...pat(), ...pmt([[0x24, VIDEO_PID]])])).reason, /HEVC/);
  assert.match(checkRemuxable(new Uint8Array(1000)).reason, /not an MPEG-TS/);
});

for (const splitFirst of [false, true]) {
  test(`remuxed MP4 tables are correct${splitFirst ? ' when a NAL is split across PES packets' : ''}`, async () => {
    const frames = videoFrames(6);
    // Two TS "segments", split at a packet boundary, like HLS delivers them.
    const stream = buildStream({ frames, splitFirst });
    const mid = Math.floor(stream.length / 188 / 2) * 188;
    const mp4 = await remux([stream.subarray(0, mid), stream.subarray(mid)]);

    const top = boxes(mp4);
    assert.deepEqual(top.map((b) => b.type), ['ftyp', 'mdat', 'moov']);
    const mdat = top[1];
    assert.equal(mdat.start + mdat.size, top[2].start, 'mdat size header was patched');

    const [video, audio] = boxes(top[2].body).filter((b) => b.type === 'trak');
    const avc1 = child(video, 'mdia/minf/stbl/stsd/avc1');
    assert.equal(avc1.body.subarray(24, 28).join(), [1, 144, 1, 44].join(), 'avc1 is 400x300');

    const stbl = child(video, 'mdia/minf/stbl');
    const sizes = Array.from({ length: u32(child(stbl, 'stsz').body, 8) }, (_, i) => u32(child(stbl, 'stsz').body, 12 + i * 4));
    const expected = frames.map((f) => f.payloadNals.reduce((s, n) => s + 4 + n.length, 0));
    assert.deepEqual(sizes, expected, 'one sample per frame, AUD/SPS/PPS stripped, NAL split rejoined');

    // ctts must be non-negative: the B-frame offsets (-3000) are shifted by +3000.
    const ctts = table(child(stbl, 'ctts')).flatMap((e) => Array(u32(e, 0)).fill(u32(e, 4)));
    assert.deepEqual(ctts, [3000, 6000, 0, 6000, 0, 6000]);
    const elst = child(video, 'edts/elst');
    assert.equal(u32(elst.body, 12), 3000, 'edit list starts at the earliest presentation time');
    assert.deepEqual(table(child(stbl, 'stss'), 4).map((e) => u32(e, 0)), [1], 'only the IDR is a sync sample');

    const astbl = child(audio, 'mdia/minf/stbl');
    assert.equal(u32(child(astbl, 'stsz').body, 8), 10, 'one sample per ADTS frame');
    assert.equal(u32(child(audio, 'mdia/mdhd').body, 12), 44100, 'audio timescale = sample rate');
  });
}
