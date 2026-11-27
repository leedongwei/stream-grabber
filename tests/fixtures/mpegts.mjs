// Synthetic MPEG-TS streams and MP4 box inspection, shared by the remux and download page tests.
// The stream is built byte by byte: PAT/PMT, H.264 access units in PES packets
// (optionally one split mid-NAL across two PES), and ADTS AAC frames.

// --- Tiny MPEG-TS muxer ------------------------------------------------------

export const PMT_PID = 0x1000;
export const VIDEO_PID = 0x100;
export const AUDIO_PID = 0x101;
export const cc = new Map();

export function packets(pid, payload) {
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

export const psi = (section) => new Uint8Array([0, ...section, 0, 0, 0, 0]); // pointer field + section + fake CRC
export const pat = () => packets(0, psi([0x00, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xe0 | (PMT_PID >> 8), PMT_PID & 0xff]));
export function pmt(streams) {
  const es = streams.flatMap(([type, pid]) => [type, 0xe0 | (pid >> 8), pid & 0xff, 0xf0, 0]);
  return packets(PMT_PID, psi([0x02, 0xb0, 13 + es.length, 0, 1, 0xc1, 0, 0, 0xe1, 0x00, 0xf0, 0, ...es]));
}

export function ts5(prefix, t) {
  return [(prefix << 4) | ((t >> 29) & 0x0e) | 1, (t >> 22) & 0xff, ((t >> 14) & 0xfe) | 1, (t >> 7) & 0xff, ((t << 1) & 0xfe) | 1];
}
export function pes(streamId, payload, pts, dts = pts) {
  const hdr = dts !== pts ? [0x80, 0xc0, 10, ...ts5(3, pts), ...ts5(1, dts)] : [0x80, 0x80, 5, ...ts5(2, pts)];
  return new Uint8Array([0, 0, 1, streamId, 0, 0, ...hdr, ...payload]);
}

// --- Synthetic H.264 / AAC ---------------------------------------------------

export const hex = (h) => Uint8Array.from(h.match(/../g), (b) => parseInt(b, 16));
export const SPS = hex('274d4015a9183213fde00d418041adb0ad7bdf01'); // Main profile, 400x300
export const PPS = hex('28de0988');
export const nal = (header, n) => new Uint8Array([header, ...Array.from({ length: n }, (_, i) => 0x11 + (i % 200))]);
export const annexB = (...nals) => new Uint8Array(nals.flatMap((n) => [0, 0, 0, 1, ...n]));
export const AUD = new Uint8Array([0x09, 0xf0]);

export function adts(n) {
  const len = 7 + n;
  // LC profile, 44.1 kHz (index 4), 2 channels, no CRC
  return new Uint8Array([0xff, 0xf1, 0x50, 0x80 | (len >> 11), (len >> 3) & 0xff, ((len & 7) << 5) | 0x1f, 0xfc, ...new Array(n).fill(0x21)]);
}

export function concat(parts) {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, (o += p.length) - p.length);
  return out;
}

// --- MP4 inspection ----------------------------------------------------------

export function boxes(b, start = 0, end = b.length) {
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
export const child = (box, path) =>
  path.split('/').reduce((b, t) => b && boxes(b.body, ['stsd'].includes(b.type) ? 8 : 0).find((x) => x.type === t), box);
export const u32 = (b, o) => new DataView(b.buffer, b.byteOffset).getUint32(o);
export const table = (box, entry = 8) => Array.from({ length: u32(box.body, 4) }, (_, i) => box.body.subarray(8 + i * entry, 8 + (i + 1) * entry));

// I P B P B ... with B-frames presented before their decode time (negative
// composition offset), as in Apple's bipbop sample.
export function videoFrames(n) {
  return Array.from({ length: n }, (_, i) => {
    const dts = i * 3000;
    const pts = i === 0 ? 0 : i % 2 ? dts + 3000 : dts - 3000;
    const nals = i === 0 ? [AUD, SPS, PPS, nal(0x65, 300)] : [AUD, nal(0x41, 120)];
    return { es: annexB(...nals), pts, dts, payloadNals: nals.filter((x) => ![7, 8, 9].includes(x[0] & 0x1f)) };
  });
}

export function buildStream({ frames, splitFirst = false, audioFrames = 10 }) {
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

