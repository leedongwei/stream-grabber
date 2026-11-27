// TS → MP4 remuxer tests on a synthetic stream (no real media needed; see fixtures/mpegts.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { VIDEO_PID, AUDIO_PID, pat, pmt, SPS, concat, boxes, child, u32, table, videoFrames, buildStream } from './fixtures/mpegts.mjs';

const { tsStreamTypes, checkRemuxable, createMp4Writer, parseSps } = createRequire(import.meta.url)('../remux.js');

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
