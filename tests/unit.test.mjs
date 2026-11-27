// Offline unit tests: node --test tests/
// The extension scripts are plain browser scripts, so they're loaded into a VM
// context the same way the service worker loads them with importScripts().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const ctx = vm.createContext({ URL, TextDecoder, DataView, Uint8Array, Math, Number, String, Map, Set });
for (const f of ['util.js', 'hls.js']) vm.runInContext(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), ctx);
// Top-level const/let aren't properties of the context's global object, so read every name by evaluating it.
const names = 'parseM3U8 ivFor guessExt summarize exactSize bandwidthSize bitrateTagSize parseContentRange byteChunks nameFromUrl safeName withExt shortUrl stripQuery fmtBytes fmtDur fmtSize shortError';
const { parseM3U8, ivFor, guessExt, summarize, exactSize, bandwidthSize, bitrateTagSize, parseContentRange, byteChunks } = vm.runInContext(`({ ${names.split(' ').join(', ')} })`, ctx);
// Values built inside the VM have its own prototypes; compare them as plain data.
const plain = (x) => JSON.parse(JSON.stringify(x));
const { nameFromUrl, safeName, withExt, shortUrl, stripQuery, fmtBytes, fmtDur, fmtSize, shortError } = vm.runInContext(`({ ${names.split(' ').join(', ')} })`, ctx);

test('master playlist: variants sorted by bandwidth, audio renditions, session title', () => {
  const m = parseM3U8(
    `#EXTM3U
#EXT-X-SESSION-DATA:DATA-ID="com.apple.hls.title",VALUE="My Show"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aud"
360p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2800000,AVERAGE-BANDWIDTH=2000000,RESOLUTION=1280x720,FRAME-RATE=29.97,AUDIO="aud"
720p/index.m3u8?token=a`,
    'https://cdn.example.com/v/master.m3u8'
  );
  assert.equal(m.type, 'master');
  assert.equal(m.title, 'My Show');
  assert.deepEqual(plain(m.variants.map((v) => v.resolution)), ['1280x720', '640x360']);
  assert.equal(m.variants[0].url, 'https://cdn.example.com/v/720p/index.m3u8?token=a');
  assert.equal(m.variants[0].avgBandwidth, 2000000);
  assert.equal(m.media[0].url, 'https://cdn.example.com/v/audio/en.m3u8');
});

test('media playlist: sequence numbers, keys, init map, byte ranges', () => {
  const p = parseM3U8(
    `#EXTM3U
#EXT-X-MEDIA-SEQUENCE:7
#EXT-X-KEY:METHOD=AES-128,URI="key.bin"
#EXT-X-MAP:URI="init.mp4",BYTERANGE="700@0"
#EXTINF:4.0,
#EXT-X-BYTERANGE:1000@700
seg.m4s
#EXTINF:4.0,
#EXT-X-BYTERANGE:1200
seg.m4s
#EXT-X-ENDLIST`,
    'https://cdn.example.com/v/720p/index.m3u8'
  );
  assert.deepEqual(plain(p.segments.map((s) => [s.seq, s.range.offset, s.range.length])), [[7, 700, 1000], [8, 1700, 1200]]);
  assert.equal(p.segments[0].key.url, 'https://cdn.example.com/v/720p/key.bin');
  assert.equal(guessExt(p), 'mp4');
  assert.deepEqual(plain(summarize(p)), { duration: 8, segments: 2, live: false, encrypted: true, drm: null });
  assert.deepEqual(plain(exactSize(p)), { bytes: 2900, exact: true });
});

test('default AES IV is the sequence number; explicit IV is used as-is', () => {
  const hex = (u8) => Buffer.from(u8).toString('hex');
  assert.equal(hex(ivFor({}, 7)), '00000000000000000000000000000007');
  assert.equal(hex(ivFor({ iv: '0x0102' }, 0)), '00000000000000000000000000000102');
});

test('DRM keys are reported, live playlists flagged', () => {
  const p = parseM3U8('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:6,\na.ts\n', 'https://x/a.m3u8');
  const s = summarize(p);
  assert.match(s.drm, /SAMPLE-AES/);
  assert.equal(s.live, true);
});

test('size estimates from bandwidth and #EXT-X-BITRATE', () => {
  const p = parseM3U8('#EXTM3U\n#EXT-X-BITRATE:1500\n#EXTINF:10,\na.ts\n#EXTINF:10,\nb.ts\n#EXT-X-ENDLIST', 'https://x/a.m3u8');
  assert.equal(bandwidthSize(p, 2000000).bytes, 5000000);
  assert.equal(bitrateTagSize(p).bytes, 3750000);
  assert.equal(fmtSize(bitrateTagSize(p)), '≈ 3.6 MB');
});

test('names: manifest-free inference from URLs', () => {
  assert.equal(nameFromUrl('https://x.com/videos/My_Great-Trip.2024/hls/720p/index.m3u8'), 'My Great-Trip 2024');
  assert.equal(nameFromUrl('https://x.com/Big%20Buck%20Bunny/master.m3u8'), 'Big Buck Bunny');
  assert.equal(nameFromUrl('https://cdn.x.net/a8f3c9d2e1b4/master.m3u8'), null);
  assert.equal(safeName('a/b:c?'), 'a_b_c_');
});

test('URL helpers and formatting', () => {
  assert.equal(shortUrl('https://videosite.com/stream/abc/123/index-v1-a1.m3u8?t=1'), 'https://videosite.com/…/index-v1-a1.m3u8');
  assert.equal(shortUrl('https://cdn.x.com/master.m3u8'), 'https://cdn.x.com/master.m3u8');
  assert.equal(stripQuery('https://a.com/p/x.m3u8?token=1#f'), 'https://a.com/p/x.m3u8');
  assert.equal(fmtBytes(1536), '1.5 KB');
  assert.equal(fmtDur(3725), '1:02:05');
});

test('short errors', () => {
  assert.equal(shortError(Object.assign(new Error('signal timed out'), { name: 'TimeoutError' })), 'Timed out');
  assert.equal(shortError(new Error('HTTP 403')), 'HTTP 403');
  assert.equal(shortError(new Error('Not an M3U8 playlist')), 'Not a playlist');
  assert.equal(shortError(new TypeError('Failed to fetch')), 'Network error');
});

test('withExt adds the extension only when it is missing', () => {
  assert.equal(withExt('clip', 'mp4'), 'clip.mp4');
  assert.equal(withExt('clip.mp4', 'mp4'), 'clip.mp4');
  assert.equal(withExt('clip.MP4', 'mp4'), 'clip.MP4');
  assert.equal(withExt('clip.ts', 'mp4'), 'clip.ts.mp4');
  assert.equal(withExt('my.show', 'm4a'), 'my.show.m4a');
});

test('parseContentRange: start, end and total; "*" total; junk', () => {
  assert.deepEqual(plain(parseContentRange('bytes 0-4194303/10000000')), { start: 0, end: 4194303, total: 10000000 });
  assert.deepEqual(plain(parseContentRange('Bytes 5-9/*')), { start: 5, end: 9, total: null });
  assert.equal(parseContentRange('bytes */1234'), null);
  assert.equal(parseContentRange(null), null);
});

test('byteChunks: covers the file exactly, last chunk shorter', () => {
  assert.deepEqual(plain(byteChunks(10, 4)), [{ offset: 0, length: 4 }, { offset: 4, length: 4 }, { offset: 8, length: 2 }]);
  assert.deepEqual(plain(byteChunks(8, 4)), [{ offset: 0, length: 4 }, { offset: 4, length: 4 }]);
  assert.deepEqual(plain(byteChunks(3, 4)), [{ offset: 0, length: 3 }]);
});
