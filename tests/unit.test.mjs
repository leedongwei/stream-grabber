// Offline unit tests: node --test tests/
// The extension scripts are plain browser scripts, so they're loaded into a VM
// context the same way the service worker loads them with importScripts().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { runScripts, plain } from './fixtures/vm.mjs';

const ctx = vm.createContext({ URL, TextDecoder, DataView, Uint8Array, Math, Number, String, Map, Set });
runScripts(ctx, ['util.js', 'hls.js']);
// Top-level const/let aren't properties of the context's global object, so read every name by evaluating it.
const names =
  'parseM3U8 ivFor guessExt summarize exactSize bandwidthSize bitrateTagSize parseContentRange byteChunks mapId rangeHeader ' +
  'isMeaningfulName nameFromUrl safeName withExt shortUrl stripQuery fmtBytes fmtDur fmtSize shortError';
const {
  parseM3U8, ivFor, guessExt, summarize, exactSize, bandwidthSize, bitrateTagSize, parseContentRange, byteChunks, mapId, rangeHeader,
  isMeaningfulName, nameFromUrl, safeName, withExt, shortUrl, stripQuery, fmtBytes, fmtDur, fmtSize, shortError,
} = vm.runInContext(`({ ${names.split(' ').join(', ')} })`, ctx);

const hex = (u8) => Buffer.from(u8).toString('hex');

// --- Playlists ----------------------------------------------------------------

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

test('master playlist: renditions without URI, missing attributes, a trailing tag without a URL', () => {
  const m = parseM3U8(
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="fr"\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n#EXT-X-SOMETHING\nlo.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=5000\n',
    'https://x/m.m3u8'
  );
  assert.equal(m.variants.length, 1);
  assert.deepEqual(plain(m.variants[0]), { bandwidth: 1000, avgBandwidth: 0, resolution: '', frameRate: 0, audio: null, url: 'https://x/lo.m3u8' });
  assert.deepEqual(plain(m.media[0]), { type: 'AUDIO', groupId: 'a', name: 'fr', language: 'fr', isDefault: false, url: null });
  assert.equal(m.title, null);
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
  assert.equal(rangeHeader(p.segments[1].range), 'bytes=1700-2899');
  assert.equal(rangeHeader(null), null);
  assert.equal(p.segments[0].key.url, 'https://cdn.example.com/v/720p/key.bin');
  assert.equal(p.segments[0].key.keyFormat, 'identity');
  assert.equal(mapId(p.segments[0].map), 'https://cdn.example.com/v/720p/init.mp4|0-700');
  assert.equal(mapId(p.segments[0].map), mapId(p.segments[1].map), 'both segments share the init segment');
  assert.equal(mapId(null), '');
  assert.equal(guessExt(p), 'mp4');
  assert.deepEqual(plain(summarize(p)), { duration: 8, segments: 2, live: false, encrypted: true, drm: null });
  assert.deepEqual(plain(exactSize(p)), { bytes: 2900, exact: true }, 'the shared init segment is counted once');
});

test('media playlist: rejects non-playlists, accepts CRLF and blank lines', () => {
  assert.throws(() => parseM3U8('<html></html>', 'https://x/a.m3u8'), /Not an M3U8/);
  assert.throws(() => parseM3U8('', 'https://x/a.m3u8'), /Not an M3U8/);
  const p = parseM3U8('#EXTM3U\r\n\r\n#EXTINF:5.5,\r\na.ts\r\n#EXT-X-ENDLIST\r\n', 'https://x/v/a.m3u8');
  assert.deepEqual(plain(p.segments.map((s) => [s.url, s.duration])), [['https://x/v/a.ts', 5.5]]);
  assert.equal(p.endList, true);
});

test('media playlist: a key applies until METHOD=NONE', () => {
  const p = parseM3U8(
    '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k1",IV=0x01\n#EXTINF:1,\na.ts\n#EXTINF:1,\nb.ts\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:1,\nc.ts\n',
    'https://x/a.m3u8'
  );
  assert.deepEqual(plain(p.segments.map((s) => s.key?.url ?? null)), ['https://x/k1', 'https://x/k1', null]);
  assert.equal(p.segments[0].key.iv, '0x01');
});

test('media playlist: a byte range without an offset continues only from a ranged segment', () => {
  const p = parseM3U8('#EXTM3U\n#EXTINF:1,\n#EXT-X-BYTERANGE:10@5\na.ts\n#EXTINF:1,\nfull.ts\n#EXTINF:1,\n#EXT-X-BYTERANGE:7\na.ts\n', 'https://x/a.m3u8');
  assert.deepEqual(plain(p.segments.map((s) => s.range)), [{ length: 10, offset: 5 }, null, { length: 7, offset: 0 }]);
  assert.equal(exactSize(p), null, 'not exact when a segment has no range');
  assert.equal(exactSize({ segments: [] }), null);
});

test('media playlist: titles from #EXTINF, but not generic ones', () => {
  const t = (title) => parseM3U8(`#EXTM3U\n#EXTINF:1,${title}\na.ts\n`, 'https://x/a.m3u8').title;
  assert.equal(t('Episode One'), 'Episode One');
  assert.equal(t('segment-0'), null);
  assert.equal(t('no desc'), null);
  assert.equal(t(''), null);
});

test('DRM keys are reported, live playlists flagged', () => {
  const p = parseM3U8('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:6,\na.ts\n', 'https://x/a.m3u8');
  const s = summarize(p);
  assert.equal(s.drm, 'SAMPLE-AES (com.apple.streamingkeydelivery)');
  assert.equal(s.encrypted, false, 'only AES-128 counts as encryption we can undo');
  assert.equal(s.live, true);
});

test('guessExt: from the init map or the first segment URL, ignoring the query', () => {
  const ext = (seg, extra = '') => guessExt(parseM3U8(`#EXTM3U\n${extra}#EXTINF:1,\n${seg}\n`, 'https://x/a.m3u8'));
  assert.equal(ext('a.ts?x=.mp4'), 'ts');
  assert.equal(ext('a.m4s'), 'mp4');
  assert.equal(ext('a.cmfv'), 'mp4');
  assert.equal(ext('a.m4a'), 'm4a');
  assert.equal(ext('a.aac'), 'aac');
  assert.equal(ext('a.mp3'), 'mp3');
  assert.equal(ext('segment?id=1'), 'ts', 'no extension: assume MPEG-TS');
  assert.equal(ext('a.bin', '#EXT-X-MAP:URI="init"\n'), 'mp4');
  assert.equal(guessExt({ segments: [] }), 'ts');
});

test('AES IV: the sequence number by default (above 32 bits too); an explicit IV is padded, with or without 0x', () => {
  assert.equal(hex(ivFor({}, 7)), '00000000000000000000000000000007');
  assert.equal(hex(ivFor({}, 2 ** 32 + 5)), '00000000000000000000000100000005');
  assert.equal(hex(ivFor({ iv: '0x0102' }, 0)), '00000000000000000000000000000102');
  assert.equal(hex(ivFor({ iv: 'ABCDEF' }, 9)), '00000000000000000000000000abcdef');
});

// --- Sizes and byte ranges ----------------------------------------------------

test('size estimates from bandwidth and #EXT-X-BITRATE, and when there is nothing to go on', () => {
  const p = parseM3U8('#EXTM3U\n#EXT-X-BITRATE:1500\n#EXTINF:10,\na.ts\n#EXTINF:10,\nb.ts\n#EXT-X-ENDLIST', 'https://x/a.m3u8');
  assert.equal(bandwidthSize(p, 2000000).bytes, 5000000);
  assert.equal(bitrateTagSize(p).bytes, 3750000);
  assert.equal(fmtSize(bitrateTagSize(p)), '≈ 3.6 MB');
  assert.equal(bandwidthSize(p, 0), null);
  assert.equal(bandwidthSize({ duration: 0 }, 1000), null);
  assert.equal(bitrateTagSize(parseM3U8('#EXTM3U\n#EXTINF:10,\na.ts\n', 'https://x/a.m3u8')), null, 'no #EXT-X-BITRATE tags');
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

// --- Names ----------------------------------------------------------------------

test('isMeaningfulName rejects generic words, IDs and hashes', () => {
  for (const n of ['master', 'index', 'Playlist', '720p', '1080', 'v2', '1920x1080', '3000k', 'chunklist_b123', 'a8f3c9d2-e1b4', 'abc123def456ghi', 'ab', '12345', '']) {
    assert.equal(isMeaningfulName(n), false, n);
  }
  for (const n of ['Big Buck Bunny', 'my_trip-2024', 'Episode 12', 'Sintel']) assert.equal(isMeaningfulName(n), true, n);
});

test('nameFromUrl: the last readable path segment; bad URLs and bad escapes', () => {
  assert.equal(nameFromUrl('https://x.com/videos/My_Great-Trip.2024/hls/720p/index.m3u8'), 'My Great-Trip 2024');
  assert.equal(nameFromUrl('https://x.com/Big%20Buck%20Bunny/master.m3u8'), 'Big Buck Bunny');
  assert.equal(nameFromUrl('https://cdn.x.net/a8f3c9d2e1b4/master.m3u8'), null);
  assert.equal(nameFromUrl('https://x.com/100%/Trip%ZZ.mp4'), 'Trip%ZZ', 'an undecodable segment is used as-is');
  assert.equal(nameFromUrl('not a url'), null);
  assert.equal(nameFromUrl('https://x.com/'), null);
});

test('safeName: reserved characters, empty input, control characters, whitespace and length', () => {
  assert.equal(safeName('a/b:c?'), 'a_b_c_');
  assert.equal(safeName('???'), '_', 'a run of reserved characters becomes one _');
  assert.equal(safeName(''), 'video');
  assert.equal(safeName(null), 'video');
  assert.equal(safeName('  a \t\n b  '), 'a _ b');
  assert.equal(safeName('a   b'), 'a b');
  assert.equal(safeName('x'.repeat(200)).length, 150);
});

test('withExt adds the extension only when it is missing', () => {
  assert.equal(withExt('clip', 'mp4'), 'clip.mp4');
  assert.equal(withExt('clip.mp4', 'mp4'), 'clip.mp4');
  assert.equal(withExt('clip.MP4', 'mp4'), 'clip.MP4');
  assert.equal(withExt('clip.ts', 'mp4'), 'clip.ts.mp4');
  assert.equal(withExt('my.show', 'm4a'), 'my.show.m4a');
});

// --- URLs, formatting, errors ---------------------------------------------------

test('URL helpers, and unparsable input left alone', () => {
  assert.equal(shortUrl('https://videosite.com/stream/abc/123/index-v1-a1.m3u8?t=1'), 'https://videosite.com/…/index-v1-a1.m3u8');
  assert.equal(shortUrl('https://cdn.x.com/master.m3u8'), 'https://cdn.x.com/master.m3u8');
  assert.equal(shortUrl('https://cdn.x.com/'), 'https://cdn.x.com/');
  assert.equal(shortUrl('nope'), 'nope');
  assert.equal(stripQuery('https://a.com/p/x.m3u8?token=1#f'), 'https://a.com/p/x.m3u8');
  assert.equal(stripQuery('nope?x=1'), 'nope?x=1');
});

test('formatting bytes, durations and sizes', () => {
  assert.equal(fmtBytes(0), '0 B');
  assert.equal(fmtBytes(512), '512 B');
  assert.equal(fmtBytes(1536), '1.5 KB');
  assert.equal(fmtBytes(5 * 1024 ** 5), '5120.0 TB', 'TB is the largest unit');
  assert.equal(fmtDur(65), '1:05');
  assert.equal(fmtDur(3600), '1:00:00');
  assert.equal(fmtDur(3725), '1:02:05');
  assert.equal(fmtDur(undefined), '0:00');
  assert.equal(fmtDur(59.6), '1:00', 'rounded to the nearest second');
  assert.equal(fmtSize(null), null);
  assert.equal(fmtSize({ bytes: 2048, exact: true }), '2.0 KB', 'no ≈ for an exact size');
});

test('short errors', () => {
  assert.equal(shortError(Object.assign(new Error('signal timed out'), { name: 'TimeoutError' })), 'Timed out');
  assert.equal(shortError(new Error('HTTP 403')), 'HTTP 403');
  assert.equal(shortError(new Error('Request failed: HTTP 502 Bad Gateway')), 'HTTP 502', 'the status is found anywhere');
  assert.equal(shortError(new Error('Not an M3U8 playlist')), 'Not a playlist');
  assert.equal(shortError(new TypeError('Failed to fetch')), 'Network error');
  assert.equal(shortError('boom'), 'boom');
  assert.equal(shortError(new Error('x'.repeat(60))), 'x'.repeat(60), '60 characters fit');
  assert.equal(shortError(new Error('x'.repeat(100))), 'x'.repeat(57) + '…');
});
