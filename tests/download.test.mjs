// Download page tests: download.js runs in a VM with a stand-in DOM and Chrome APIs,
// against a local HTTP server. Covers MP4 files (single request and parallel byte
// ranges), HLS streams (AES-128, fMP4 init maps, byte ranges, retries, TS → MP4),
// the save targets, naming, and what the page looks like before, during and after.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { createCipheriv, randomBytes } from 'node:crypto';
import http from 'node:http';
import vm from 'node:vm';
import { buildStream, videoFrames, concat, pat, pmt, boxes, VIDEO_PID } from './fixtures/mpegts.mjs';
import { runScripts, plain, fakeElement, texts, waitFor } from './fixtures/vm.mjs';

const CHUNK = 4 * 1024 * 1024; // download.js splits files into parts of this size

const MP4 = new Uint8Array(1000).fill(7);
const BIG = new Uint8Array(randomBytes(3 * CHUNK + 123)); // 4 parts, the last one short
const SEG = new Uint8Array(188 * 4).fill(0xff); // not real MPEG-TS, so it's saved as .ts without remuxing
const SLOW = Array.from({ length: 24 }, (_, i) => new Uint8Array(188).fill(i)); // distinct bytes, to check the order

// AES-128: two segments starting at media sequence 5, so the default IVs are 5 and 6.
const KEY = new Uint8Array(randomBytes(16));
const PLAIN = [new Uint8Array(500).fill(0x10), new Uint8Array(300).fill(0x20)];
const ivOf = (seq) => Buffer.from(seq.toString(16).padStart(32, '0'), 'hex');
const encrypt = (data, seq) => {
  const c = createCipheriv('aes-128-cbc', KEY, ivOf(seq));
  return Buffer.concat([c.update(data), c.final()]);
};
const CIPHER = PLAIN.map((p, i) => encrypt(p, 5 + i));

// fMP4: the init segment changes before the last segment.
const INIT = [new Uint8Array(40).fill(0xa1), new Uint8Array(30).fill(0xa2)];
const FRAG = [new Uint8Array(100).fill(1), new Uint8Array(100).fill(2), new Uint8Array(100).fill(3)];

// Byte ranges of one file, on a server that ignores Range and always sends the whole file.
const ALL = new Uint8Array(400).map((_, i) => i & 0xff);

// A real H.264 + AAC transport stream, cut into two segments at a packet boundary.
const TS = buildStream({ frames: videoFrames(6) });
const TS_MID = Math.floor(TS.length / 188 / 2) * 188;
const TS_SEGS = [TS.subarray(0, TS_MID), TS.subarray(TS_MID)];
const HEVC = concat([...pat(), ...pmt([[0x24, VIDEO_PID]])]);

const mediaPlaylist = (segs, extra = '', end = '#EXT-X-ENDLIST\n') =>
  '#EXTM3U\n#EXT-X-TARGETDURATION:10\n' + extra + segs.map((s) => `#EXTINF:10,\n${s}\n`).join('') + end;

let server;
let base;
let requests = []; // { path, range, ifRange } of every request, in order
let inFlight = 0; // /slow segment GETs not answered yet
let peak = 0; // most /slow segment requests in flight at once, since the test last reset it
const hits = new Map(); // path -> number of requests so far

// Replies with a byte range of `data` if one was asked for, else all of it.
function sendRanged(req, res, data, headers = {}, total = data.length) {
  const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
  if (!m) return res.writeHead(200, { 'Content-Length': data.length, ...headers }).end(data);
  const start = Number(m[1]);
  const end = Math.min(Number(m[2]), data.length - 1);
  res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': end - start + 1, ...headers });
  res.end(data.subarray(start, end + 1));
}

before(async () => {
  server = http.createServer((req, res) => {
    const path = req.url.split('?')[0];
    const n = (hits.get(path) || 0) + 1;
    hits.set(path, n);
    requests.push({ path, range: req.headers.range, ifRange: req.headers['if-range'] });
    const body = (data, type) => res.writeHead(200, { 'Content-Length': data.length, ...(type && { 'Content-Type': type }) }).end(req.method === 'HEAD' ? undefined : data);
    const playlist = (text) => res.end(text);

    // MP4 files
    if (path === '/movie.mp4') return body(MP4);
    if (path === '/ranged.mp4') return sendRanged(req, res, BIG, { ETag: '"v1"', 'Last-Modified': 'Wed, 01 Jan 2025 00:00:00 GMT' });
    if (path === '/weak.mp4') return sendRanged(req, res, BIG, { ETag: 'W/"v1"', 'Last-Modified': 'Wed, 01 Jan 2025 00:00:00 GMT' });
    if (path === '/norange.mp4') return body(BIG);
    if (path === '/nototal.mp4') return sendRanged(req, res, BIG, {}, '*');
    // The file changes after the first part: If-Range no longer matches, so the server sends all of it.
    if (path === '/changed.mp4') return n === 1 ? sendRanged(req, res, BIG, { ETag: '"v1"' }) : body(BIG);
    if (path === '/hang.mp4') return; // never answers

    // HLS
    if (path === '/media.m3u8') return playlist(mediaPlaylist(['seg0.ts', 'seg1.ts']));
    if (/^\/seg\d\.ts$/.test(path)) return body(SEG);
    // Segments that take a while, so a test can change the number of requests mid-download.
    if (path === '/slow.m3u8') return playlist(mediaPlaylist(Array.from({ length: SLOW.length }, (_, i) => `slow${i}.ts`)));
    if (path === '/slowinit.m3u8') return playlist(mediaPlaylist(Array.from({ length: SLOW.length }, (_, i) => `slow${i}.ts`), '#EXT-X-MAP:URI="slowinit.mp4"\n'));
    if (path === '/slowinit.mp4') return setTimeout(() => body(INIT[0]), 100);
    if (/^\/slow\d+\.ts$/.test(path)) {
      const counted = req.method === 'GET'; // not the page's HEAD size check
      if (counted) peak = Math.max(peak, ++inFlight);
      return setTimeout(() => (counted && inFlight--, body(SLOW[Number(path.slice(5, -3))])), 40);
    }
    if (path === '/aes.m3u8') return playlist(mediaPlaylist(['aes0.ts', 'aes1.ts'], '#EXT-X-MEDIA-SEQUENCE:5\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n'));
    if (path === '/key.bin') return body(KEY);
    if (/^\/aes\d\.ts$/.test(path)) return body(CIPHER[Number(path[4])]);
    if (path === '/fmp4.m3u8')
      return playlist(
        '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="init0.mp4"\n#EXTINF:4,\nf0.m4s\n#EXTINF:4,\nf1.m4s\n' +
          '#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="init1.mp4"\n#EXTINF:4,\nf2.m4s\n#EXT-X-ENDLIST\n'
      );
    if (/^\/init\d\.mp4$/.test(path)) return body(INIT[Number(path[5])]);
    if (/^\/f\d\.m4s$/.test(path)) return body(FRAG[Number(path[2])]);
    if (path === '/ranges.m3u8') return playlist(mediaPlaylist(['#EXT-X-BYTERANGE:100@0\nall.ts', '#EXT-X-BYTERANGE:150\nall.ts']));
    if (path === '/all.ts') return body(ALL);
    if (path === '/flaky.m3u8') return playlist(mediaPlaylist(['seg0.ts', 'seg1.ts', 'flaky1.ts']));
    if (path === '/flaky1.ts') return n === 1 ? res.writeHead(500).end() : body(SEG);
    if (path === '/h264.m3u8') return playlist(mediaPlaylist(['h264-0.ts', 'h264-1.ts']));
    if (/^\/h264-\d\.ts$/.test(path)) return body(TS_SEGS[Number(path[6])]);
    if (path === '/hevc.m3u8') return playlist(mediaPlaylist(['hevc0.ts']));
    if (path === '/hevc0.ts') return body(HEVC);
    if (path === '/drm.m3u8') return playlist(mediaPlaylist(['seg0.ts'], '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k",KEYFORMAT="com.apple.streamingkeydelivery"\n'));
    if (path === '/live.m3u8') return playlist(mediaPlaylist(['seg0.ts', 'seg1.ts'], '', ''));
    if (path === '/master.m3u8')
      return playlist(
        '#EXTM3U\n#EXT-X-SESSION-DATA:DATA-ID="com.apple.hls.title",VALUE="Manifest Title"\n' +
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"\n' +
          '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aud"\nlo/index.m3u8\n' +
          '#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,FRAME-RATE=29.97,AUDIO="aud"\nhi/index.m3u8\n'
      );
    if (/^\/(lo|hi)\/index\.m3u8$/.test(path)) return playlist(mediaPlaylist(['v0.ts', 'v1.ts']));
    if (/^\/(lo|hi)\/v\d\.ts$/.test(path)) return body(SEG);
    if (path === '/audio/en.m3u8') return playlist(mediaPlaylist(['a0.aac', 'a1.aac']));
    if (/^\/audio\/a\d\.aac$/.test(path)) return body(new Uint8Array(50).fill(Number(path.at(-5)) + 1));
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

class Option {
  constructor(text, value, defaultSelected = false, selected = false) {
    Object.assign(this, { tag: 'option', textContent: text, value, selected });
  }
}

// Opens the download page in a tab at `tabIndex`, and records what it asks Chrome to do.
// `picker` stands in for showSaveFilePicker; without one, files go through Chrome's downloader.
// Waits until Download is enabled, or until `ready($)` when a page that can't download is expected.
async function openPage(query, { tabIndex = 4, move, picker, ready = true } = {}) {
  requests = [];
  hits.clear();
  const calls = { moved: [], downloads: [], shown: [], defaultFolder: 0, rules: [] };
  const listeners = {};
  // The form's defaults from download.html.
  const byId = new Map(
    Object.entries({ toMp4: { checked: true }, toDisk: { checked: true }, conc: { value: '3' }, concAdjust: { hidden: true }, cancel: { hidden: true }, reveal: { hidden: true }, start: { disabled: true } }).map(
      ([id, props]) => ['#' + id, Object.assign(fakeElement(), props)]
    )
  );
  const ctx = vm.createContext({
    URL,
    URLSearchParams,
    Blob,
    DOMException,
    TextDecoder,
    AbortController,
    AbortSignal,
    Option,
    crypto,
    fetch,
    performance,
    setTimeout,
    clearTimeout,
    location: { search: '?' + new URLSearchParams(query) },
    navigator: { platform: 'MacIntel' },
    document: {
      title: '',
      head: fakeElement('head'),
      createElement: fakeElement,
      querySelectorAll: () => [],
      querySelector: (s) => {
        if (!s.startsWith('#')) return null;
        if (!byId.has(s)) byId.set(s, fakeElement());
        return byId.get(s);
      },
    },
    addEventListener: (type, fn) => (listeners[type] = fn),
    chrome: {
      runtime: { id: 'test-extension' },
      tabs: {
        getCurrent: async () => ({ id: 42, index: tabIndex, windowId: 1 }),
        move: move || (async (id, props) => void calls.moved.push({ id, ...props })),
      },
      downloads: {
        download: async (o) => {
          const bytes = new Uint8Array(await resolveObjectURL(o.url).arrayBuffer());
          calls.downloads.push({ ...o, bytes });
          return calls.downloads.length;
        },
        show: (id) => calls.shown.push(id),
        showDefaultFolder: () => calls.defaultFolder++,
      },
      declarativeNetRequest: { updateSessionRules: async (r) => void calls.rules.push(r) },
    },
  });
  vm.runInContext('globalThis.window = globalThis;', ctx);
  if (picker) ctx.showSaveFilePicker = picker;
  runScripts(ctx, ['util.js', 'dom.js', 'hls.js', 'remux.js', 'download.js']);
  const $ = (id) => ctx.document.querySelector('#' + id);
  if (ready === true) assert.ok(await waitFor(() => canDownload($)), 'Download button never enabled');
  else assert.ok(await waitFor(() => ready($)), 'page never got to the expected state');
  return { calls, $, ctx, listeners };
}

// Ready to download, and (for HLS) done checking the format.
const canDownload = ($) => $('start').disabled === false && $('fmtNote').textContent !== 'Checking stream…';

async function download($) {
  $('start').onclick();
  await waitFor(() => /complete|Failed|Cancelled/.test($('stats').textContent));
  return $('stats').textContent;
}

const logText = ($) => $('log').children.map((n) => n.textContent).join('\n');
// Compares bytes without printing megabytes of diff on failure.
const sameBytes = (actual, expected, msg) => assert.ok(Buffer.from(actual).equals(Buffer.from(expected)), msg || 'bytes differ');
const saved = (calls) => calls.downloads.map((d) => [d.filename, d.bytes.length]);

// A stand-in for showSaveFilePicker that records the options and every write.
function fakePicker(name, { move } = {}) {
  const rec = { options: null, moves: [], writes: [], closed: false, aborted: false };
  const handle = {
    name,
    move: move || (async (n) => (rec.moves.push(n), (handle.name = n))),
    createWritable: async () => ({
      write: async (chunk) => void rec.writes.push(chunk),
      close: async () => void (rec.closed = true),
      abort: async () => void (rec.aborted = true),
    }),
  };
  rec.picker = async (options) => ((rec.options = options), handle);
  return rec;
}

// --- Tab position -------------------------------------------------------------

test('an MP4 download moves its tab to the far left', async () => {
  const { calls, $ } = await openPage({ kind: 'file', url: `${base}/movie.mp4`, title: 'Movie' });
  $('conc').value = '1';
  assert.deepEqual(calls.moved, [], 'the tab stays put until the download starts');
  assert.match(await download($), /complete/);
  assert.deepEqual(calls.moved, [{ id: 42, index: 0 }]);
});

test('an HLS download moves its tab to the far left', async () => {
  const { calls, $ } = await openPage({ kind: 'hls', url: `${base}/media.m3u8`, title: 'Stream' });
  assert.deepEqual(calls.moved, []);
  assert.match(await download($), /complete/);
  assert.deepEqual(calls.moved, [{ id: 42, index: 0 }]);
});

test('a tab that is already first is not moved', async () => {
  const { calls, $ } = await openPage({ kind: 'file', url: `${base}/movie.mp4` }, { tabIndex: 0 });
  $('conc').value = '1';
  assert.match(await download($), /complete/);
  assert.deepEqual(calls.moved, []);
});

test('cancelling the save dialog leaves the tab where it was', async () => {
  const picker = async () => {
    throw Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' });
  };
  const { calls, $ } = await openPage({ kind: 'file', url: `${base}/movie.mp4` }, { picker });
  $('toDisk').checked = true;
  assert.match(await download($), /Cancelled/);
  assert.deepEqual(calls.moved, []);
});

test('a failed move is logged and the download still completes', async () => {
  const move = async () => {
    throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
  };
  const { calls, $ } = await openPage({ kind: 'file', url: `${base}/movie.mp4` }, { move });
  $('conc').value = '1';
  assert.match(await download($), /complete/);
  assert.match(logText($), /Could not move the tab/);
  assert.equal(calls.downloads.length, 1);
});

// --- MP4 files ----------------------------------------------------------------

test('MP4 page: name from the title, size from the popup, Referer rule for this tab only', async () => {
  const { calls, $, ctx } = await openPage({ kind: 'file', url: `${base}/movie.mp4`, title: 'My: Movie', referer: 'https://site.example/watch', size: '52428800' });
  assert.equal($('name').value, 'My_ Movie');
  assert.equal(ctx.document.title, 'My_ Movie');
  assert.equal($('heading').textContent, 'My_ Movie');
  assert.deepEqual(texts($('info')), ['MP4', '50.0 MB']);
  const rule = calls.rules[0].addRules[0];
  assert.equal(rule.id, 100042, 'rule id is 100000 + tab id');
  assert.deepEqual(plain(rule.condition.tabIds), [42]);
  assert.deepEqual(plain(rule.action.requestHeaders.map((h) => [h.header, h.value])), [['referer', 'https://site.example/watch'], ['origin', 'https://site.example']]);
});

test('MP4 with Parallel requests 1: one plain request', async () => {
  const { calls, $ } = await openPage({ kind: 'file', url: `${base}/ranged.mp4`, title: 'Movie' });
  $('conc').value = '1';
  assert.match(await download($), /complete/);
  assert.deepEqual(requests.map((r) => r.range), [undefined]);
  assert.deepEqual(saved(calls), [['Movie.mp4', BIG.length]]);
  sameBytes(calls.downloads[0].bytes, BIG);
});

test('MP4 with byte ranges: 4 MB parts in parallel, reassembled in order, guarded by If-Range', async () => {
  const { calls, $ } = await openPage({ kind: 'file', url: `${base}/ranged.mp4`, title: 'Movie' });
  assert.match(await download($), /complete/);
  assert.deepEqual(
    requests.map((r) => r.range).sort((a, b) => parseInt(a.slice(6)) - parseInt(b.slice(6))),
    [`bytes=0-${CHUNK - 1}`, `bytes=${CHUNK}-${2 * CHUNK - 1}`, `bytes=${2 * CHUNK}-${3 * CHUNK - 1}`, `bytes=${3 * CHUNK}-${BIG.length - 1}`]
  );
  assert.equal(requests[0].ifRange, undefined, 'the first part has nothing to compare against');
  assert.deepEqual(requests.slice(1).map((r) => r.ifRange), ['"v1"', '"v1"', '"v1"'], 'later parts send the strong ETag');
  assert.match(logText($), /Downloading in 4 parts, 3 at a time/);
  assert.equal(calls.downloads.length, 1);
  sameBytes(calls.downloads[0].bytes, BIG, 'bytes match the file exactly');
});

test('MP4 with a weak ETag: If-Range falls back to Last-Modified', async () => {
  const { $ } = await openPage({ kind: 'file', url: `${base}/weak.mp4` });
  assert.match(await download($), /complete/);
  assert.deepEqual([...new Set(requests.slice(1).map((r) => r.ifRange))], ['Wed, 01 Jan 2025 00:00:00 GMT']);
});

test('MP4 on a server without byte ranges: the 200 reply is used as the whole file', async () => {
  const { calls, $ } = await openPage({ kind: 'file', url: `${base}/norange.mp4` });
  assert.match(await download($), /complete/);
  assert.equal(requests.length, 1, 'no second request');
  assert.match(logText($), /doesn't support partial downloads/);
  sameBytes(calls.downloads[0].bytes, BIG);
});

test('MP4 whose size the server does not report: starts over with one plain request', async () => {
  const { calls, $ } = await openPage({ kind: 'file', url: `${base}/nototal.mp4` });
  assert.match(await download($), /complete/);
  assert.deepEqual(requests.map((r) => r.range), [`bytes=0-${CHUNK - 1}`, undefined]);
  assert.match(logText($), /did not report the file size/);
  sameBytes(calls.downloads[0].bytes, BIG);
});

test('MP4 that changes on the server midway fails instead of mixing versions, without retrying', async () => {
  const { calls, $ } = await openPage({ kind: 'file', url: `${base}/changed.mp4` });
  assert.match(await download($), /Failed/);
  assert.match(logText($), /stopped sending the requested parts/);
  assert.doesNotMatch(logText($), /Retry/);
  assert.deepEqual(calls.downloads, [], 'nothing is saved');
});

test('MP4 that cannot be fetched: short error, Download enabled again, no checkmark', async () => {
  const { calls, $, ctx } = await openPage({ kind: 'file', url: `${base}/missing.mp4` });
  assert.match(await download($), /Failed/);
  assert.match(logText($), /Failed: HTTP 404/);
  assert.deepEqual(calls.downloads, []);
  assert.equal($('start').disabled, false, 'Download can be tried again');
  assert.equal($('cancel').hidden, true);
  assert.equal($('reveal').hidden, true);
  assert.deepEqual(ctx.document.head.children, [], 'favicon unchanged');
});

test('cancelling a download discards the file; leaving the page asks first only while downloading', async () => {
  const { calls, $, listeners } = await openPage({ kind: 'file', url: `${base}/hang.mp4` });
  const leave = () => {
    const e = { prevented: false, preventDefault: () => (e.prevented = true) };
    listeners.beforeunload(e);
    return e.prevented;
  };
  assert.equal(leave(), false);
  $('start').onclick();
  await waitFor(() => $('cancel').hidden === false);
  assert.equal($('start').disabled, true);
  assert.equal(leave(), true, 'closing the tab mid-download asks first');
  $('cancel').onclick();
  assert.equal($('stats').textContent, 'Cancelling…');
  assert.ok(await waitFor(() => $('stats').textContent === 'Cancelled'));
  assert.match(logText($), /partial file was discarded/);
  assert.deepEqual(calls.downloads, []);
  assert.equal(leave(), false);
});

test('HLS: − and + change the number of parallel requests mid-download; the bytes stay in order', async () => {
  const { calls, $ } = await openPage({ url: `${base}/slow.m3u8` });
  $('conc').value = '1';
  peak = 0;
  $('start').onclick();
  await waitFor(() => inFlight === 1);
  assert.equal($('concAdjust').hidden, false, 'the buttons show while downloading');
  assert.equal($('conc').disabled, true, 'the field itself stays locked');
  assert.equal($('concDown').disabled, true, 'already at 1');
  assert.equal($('concUp').disabled, false);

  $('concUp').onclick();
  $('concUp').onclick();
  assert.equal($('conc').value, '3');
  assert.ok(await waitFor(() => inFlight === 3), 'two more requests start right away');

  $('concDown').onclick();
  $('concDown').onclick();
  assert.equal($('concDown').disabled, true);
  await waitFor(() => inFlight <= 1); // the requests already running finish
  peak = inFlight;
  assert.ok(await waitFor(() => /complete/.test($('stats').textContent)), 'download completes');
  assert.equal(peak, 1, 'back to one request at a time');
  sameBytes(calls.downloads[0].bytes, Buffer.concat(SLOW));
  assert.equal($('concAdjust').hidden, true, 'the buttons go away afterwards');
});

test('HLS fMP4: a + pressed while the init segment loads counts when the segments start', async () => {
  const { calls, $ } = await openPage({ url: `${base}/slowinit.m3u8` });
  $('conc').value = '1';
  peak = 0;
  $('start').onclick();
  assert.ok(await waitFor(() => hits.get('/slowinit.mp4') === 1), 'the init segment is on its way');
  assert.equal(inFlight, 0);
  $('concUp').onclick();
  $('concUp').onclick();
  assert.ok(await waitFor(() => /complete/.test($('stats').textContent)), 'download completes');
  assert.equal(peak, 3);
  sameBytes(calls.downloads[0].bytes, Buffer.concat([INIT[0], ...SLOW]));
});

test('MP4 in one request: − and + are disabled, and their tooltip says why', async () => {
  const { $ } = await openPage({ kind: 'file', url: `${base}/hang.mp4` });
  $('conc').value = '1';
  $('start').onclick();
  await waitFor(() => $('cancel').hidden === false);
  for (const id of ['concDown', 'concUp']) {
    assert.equal($(id).disabled, true, `${id} is disabled`);
    assert.match($(id).title, /one request.*2 or more/);
  }
  $('cancel').onclick();
  await waitFor(() => $('stats').textContent === 'Cancelled');

  // Started with more than one request, the buttons work (the first part is still on its way).
  $('conc').value = '3';
  $('start').onclick();
  await waitFor(() => $('cancel').hidden === false);
  assert.equal($('concUp').disabled, false);
  assert.equal($('concUp').title, 'One more request');
  $('cancel').onclick();
  await waitFor(() => $('stats').textContent === 'Cancelled');
});

// --- After a download -------------------------------------------------------

test('a finished download locks the form, shows a checkmark and reveals the saved file', async () => {
  const { calls, $, ctx } = await openPage({ kind: 'file', url: `${base}/movie.mp4`, title: 'Movie' });
  $('conc').value = '1';
  assert.match(await download($), /— complete$/);
  for (const id of ['start', 'name', 'conc', 'toDisk']) assert.equal($(id).disabled, true, `${id} stays disabled`);
  assert.equal($('cancel').hidden, true);
  assert.equal($('reveal').hidden, false);
  assert.match(decodeURIComponent(ctx.document.head.children[0].href), /✅/);
  $('reveal').onclick();
  assert.deepEqual(calls.shown, [1], "opens Chrome's download with the file selected");
});

test('saving to disk: last-used folder, only this file type, extension restored, bytes written', async () => {
  const disk = fakePicker('Movie'); // the user deleted ".mp4" in the dialog
  const { calls, $ } = await openPage({ kind: 'file', url: `${base}/movie.mp4`, title: 'Movie' }, { picker: disk.picker });
  $('conc').value = '1';
  assert.match(await download($), /complete/);
  assert.equal(disk.options.id, 'save', 'Chrome reopens the folder last used with this id');
  assert.equal(disk.options.suggestedName, 'Movie.mp4');
  assert.equal(disk.options.excludeAcceptAllOption, true);
  assert.deepEqual(plain(disk.options.types[0].accept), { 'video/mp4': ['.mp4'] });
  assert.deepEqual(disk.moves, ['Movie.mp4']);
  sameBytes(Buffer.concat(disk.writes), MP4);
  assert.equal(disk.closed, true);
  assert.deepEqual(calls.downloads, [], "Chrome's downloader is not used");
  $('reveal').onclick();
  assert.equal(calls.defaultFolder, 1, 'no API opens the chosen folder, so the default one opens');
});

test('saving to disk: a failed rename is logged and the file is still written', async () => {
  const disk = fakePicker('Movie', {
    move: async () => {
      throw new Error('Not allowed');
    },
  });
  const { $ } = await openPage({ kind: 'file', url: `${base}/movie.mp4`, title: 'Movie' }, { picker: disk.picker });
  $('conc').value = '1';
  assert.match(await download($), /complete/);
  assert.match(logText($), /Couldn't add \.mp4 to "Movie"/);
  assert.equal(disk.closed, true);
});

test('without the File System Access API, saving to disk is turned off', async () => {
  const { $ } = await openPage({ kind: 'file', url: `${base}/movie.mp4` });
  assert.equal($('toDisk').checked, false);
  assert.equal($('toDisk').disabled, true);
});

// --- HLS --------------------------------------------------------------------

test('HLS AES-128: segments are decrypted with the default IV (media sequence)', async () => {
  const { calls, $ } = await openPage({ kind: 'hls', url: `${base}/aes.m3u8`, title: 'Secret' });
  assert.match(texts($('info')).join(' | '), /AES-128 \(decrypted while downloading\)/);
  assert.match(await download($), /complete/);
  assert.deepEqual(saved(calls), [['Secret.ts', 800]]);
  sameBytes(calls.downloads[0].bytes, Buffer.concat(PLAIN));
});

test('HLS fMP4: saved as .mp4, each init segment written before the segments that use it', async () => {
  const { calls, $ } = await openPage({ kind: 'hls', url: `${base}/fmp4.m3u8`, title: 'Frag' });
  assert.equal($('mp4Label').hidden, true, 'no conversion option for a stream that is already MP4');
  assert.match($('fmtNote').textContent, /Saved as \.mp4/);
  assert.match(await download($), /complete/);
  assert.equal(calls.downloads[0].filename, 'Frag.mp4');
  sameBytes(calls.downloads[0].bytes, Buffer.concat([INIT[0], FRAG[0], FRAG[1], INIT[1], FRAG[2]]));
});

test('HLS byte ranges: exact size shown, and a server that ignores Range still gives the right bytes', async () => {
  const { calls, $ } = await openPage({ kind: 'hls', url: `${base}/ranges.m3u8`, title: 'Ranges' });
  assert.ok(texts($('info')).includes('250 B'), 'exact size from the byte ranges');
  assert.match(await download($), /complete/);
  sameBytes(calls.downloads[0].bytes, Buffer.from(ALL.subarray(0, 250)));
});

test('HLS: a failed segment is retried and the download completes', async () => {
  const { calls, $ } = await openPage({ kind: 'hls', url: `${base}/flaky.m3u8`, title: 'Flaky' });
  assert.match(await download($), /complete/);
  assert.match(logText($), /Retry 1 for flaky1\.ts: HTTP 500/);
  assert.equal(hits.get('/flaky1.ts'), 2);
  sameBytes(calls.downloads[0].bytes, Buffer.concat([SEG, SEG, SEG]));
});

test('HLS H.264/AAC: converted to MP4 by default, with the mdat size patched in memory', async () => {
  const { calls, $ } = await openPage({ kind: 'hls', url: `${base}/h264.m3u8`, title: 'Show' });
  assert.equal($('toMp4').disabled, false);
  assert.equal($('fmtNote').textContent, '');
  assert.match(await download($), /complete/);
  assert.match(logText($), /converting to MP4/);
  assert.equal(calls.downloads[0].filename, 'Show.mp4');
  const top = boxes(calls.downloads[0].bytes);
  assert.deepEqual(top.map((b) => b.type), ['ftyp', 'mdat', 'moov']);
  assert.equal(top[1].start + top[1].size, top[2].start, 'mdat size header was patched');
});

test('HLS H.264/AAC with Convert to MP4 unticked: saved as the original .ts', async () => {
  const { calls, $ } = await openPage({ kind: 'hls', url: `${base}/h264.m3u8`, title: 'Show' });
  $('toMp4').checked = false;
  assert.match(await download($), /complete/);
  assert.equal(calls.downloads[0].filename, 'Show.ts');
  sameBytes(calls.downloads[0].bytes, Buffer.from(TS));
});

test('HLS with an unsupported codec explains why and saves .ts', async () => {
  const { calls, $ } = await openPage({ kind: 'hls', url: `${base}/hevc.m3u8`, title: 'Hevc' });
  assert.equal($('fmtNote').textContent, "Can't convert to MP4 (uses HEVC). Saving as .ts.");
  assert.equal($('toMp4').checked, false);
  assert.equal($('toMp4').disabled, true);
  assert.match(await download($), /complete/);
  assert.equal(calls.downloads[0].filename, 'Hevc.ts');
});

test('HLS with DRM cannot be downloaded; live streams are flagged', async () => {
  const drm = await openPage({ kind: 'hls', url: `${base}/drm.m3u8` }, { ready: ($) => $('info').children.length > 1 });
  assert.equal(drm.$('start').disabled, true);
  assert.match(texts(drm.$('info')).join(' | '), /encryption \(DRM\), which can't be downloaded/);

  const live = await openPage({ kind: 'hls', url: `${base}/live.m3u8` });
  const info = texts(live.$('info'));
  assert.ok(info.includes('Live'));
  assert.ok(info.some((t) => /only the segments currently listed/.test(t)));
});

test('HLS playlist that cannot be loaded shows a short error', async () => {
  const { $ } = await openPage({ kind: 'hls', url: `${base}/gone.m3u8` }, { ready: ($) => /Couldn't/.test($('info').textContent) });
  assert.equal($('info').textContent, "Couldn't load playlist: HTTP 404");
  assert.equal($('start').disabled, true);
});

test('HLS master: name from the manifest, quality list, chosen quality and audio track downloaded', async () => {
  const { calls, $, ctx } = await openPage({ kind: 'hls', url: `${base}/master.m3u8`, title: 'Page Title' });
  assert.equal($('name').value, 'Manifest Title', 'manifest title beats the page title');
  assert.equal(ctx.document.title, 'Manifest Title');
  assert.deepEqual($('variant').children.map((o) => o.textContent), ['1280x720 · 30 fps · 2800 kbps', '640x360 · 800 kbps']);
  assert.equal($('audioRow').hidden, false);
  assert.deepEqual($('audio').children.map((o) => o.textContent), ['— Skip audio —', 'English (en)']);
  assert.equal($('audio').value, '0', 'the default track is selected');

  // Pick the lower quality.
  $('variant').value = '1';
  $('variant').onchange();
  assert.ok(await waitFor(() => canDownload($)));
  requests = [];
  $('name').value = 'My/Show';
  assert.match(await download($), /complete/);
  assert.equal(ctx.document.title, 'My_Show', 'the tab shows the edited name');
  const segPaths = requests.map((r) => r.path).filter((p) => /\.(ts|aac)$/.test(p));
  assert.ok(segPaths.every((p) => !p.startsWith('/hi/')), 'nothing from the other quality');
  assert.deepEqual(saved(calls), [['My_Show.ts', SEG.length * 2], ['My_Show-audio.aac', 100]]);
  assert.match(logText($), /Merge with: ffmpeg -i "<video file>" -i "My_Show-audio\.aac"/);
  $('reveal').onclick();
  assert.deepEqual(calls.shown, [1], 'the video, not the audio, is revealed');
});

test('HLS master: skipping audio saves just the video', async () => {
  const { calls, $ } = await openPage({ kind: 'hls', url: `${base}/master.m3u8` });
  $('audio').value = '';
  assert.match(await download($), /complete/);
  assert.deepEqual(saved(calls), [['Manifest Title.ts', SEG.length * 2]]);
});

test('no URL: the page says so', async () => {
  const { $ } = await openPage({}, { ready: ($) => $('info').textContent !== '' });
  assert.equal($('info').textContent, 'No URL given.');
});
