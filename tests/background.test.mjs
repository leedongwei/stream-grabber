// Service-worker tests: background.js runs in a VM with stand-in Chrome APIs,
// against a local HTTP server. Covers detection filters, the probe queue,
// time limits, the short error messages the popup shows, Referers, the badge,
// and state that has to survive a service-worker restart.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { source, plain } from './fixtures/vm.mjs';

const PROBE_TIMEOUT_MS = 400; // the real limit is 5 s; shortened so the suite stays fast

const media = (extra = '', seg = 'seg') =>
  '#EXTM3U\n#EXT-X-TARGETDURATION:10\n' + extra + Array.from({ length: 6 }, (_, i) => `#EXTINF:10,\n${seg}${i}.ts\n`).join('') + '#EXT-X-ENDLIST\n';

let server;
let base;
before(async () => {
  server = http.createServer((req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/master.m3u8') return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\nhi.m3u8\n');
    if (path === '/hi.m3u8') return res.end(media());
    if (path === '/tagged.m3u8') return res.end(media('#EXT-X-BITRATE:1500\n', 'slow')); // slow*.ts never answer
    if (path === '/forbidden.m3u8') return res.writeHead(403).end();
    if (path === '/page.m3u8') return res.end('<html>not a playlist</html>');
    if (/^\/seg\d\.ts$/.test(path) && req.method === 'HEAD') return res.writeHead(200, { 'Content-Length': 1250000 }).end();
    if (path === '/movie.mp4' && req.method === 'HEAD') return res.writeHead(200, { 'Content-Length': 31337 }).end();
    // /hang.m3u8 and anything else: never answer
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

// A fresh background.js instance with stubbed chrome.* APIs.
// `store` stands in for chrome.storage.session; pass the one from an earlier instance to simulate a
// service-worker restart.
function startBackground({ incognito = false, store = {} } = {}) {
  const ctx = vm.createContext({ store, fetch, AbortSignal, URL, URLSearchParams, TextDecoder, setTimeout, console: { warn() {}, log() {} } });
  // The stubs are created inside the VM so their promises belong to the same realm as
  // background.js, as in Chrome (cross-realm awaits take extra microtask turns).
  const { listeners, calls } = vm.runInContext(
    `const listeners = {};
     const calls = { rules: [], frames: [], badges: {} };
     const on = (name) => ({ addListener: (fn) => (listeners[name] = fn) });
     globalThis.chrome = {
       extension: { inIncognitoContext: ${incognito} },
       runtime: { id: 'test-extension', getURL: (p) => 'chrome-extension://test-extension/' + p, onMessage: on('message') },
       storage: { session: { get: async () => ({ ...store }), set: async (o) => void Object.assign(store, o), remove: async (k) => void delete store[k] } },
       action: { setBadgeText: async ({ tabId, text }) => void (calls.badges[tabId] = text), setBadgeBackgroundColor: async () => {} },
       webRequest: { onSendHeaders: on('send'), onHeadersReceived: on('headers'), onErrorOccurred: on('error'), onBeforeRequest: on('before') },
       tabs: { TAB_ID_NONE: -1, onRemoved: on('removed') },
       declarativeNetRequest: { updateSessionRules: async (r) => void calls.rules.push(r) },
       scripting: { executeScript: async () => calls.frames.map((result) => ({ result })) },
     };
     ({ listeners, calls });`,
    ctx
  );
  ctx.importScripts = (...files) => files.forEach((f) => vm.runInContext(source(f), ctx, { filename: f }));
  vm.runInContext(source('background.js').replace(/PROBE_TIMEOUT_MS = \d+/, `PROBE_TIMEOUT_MS = ${PROBE_TIMEOUT_MS}`), ctx);

  let n = 0;
  return {
    // Simulate the browser fetching a URL from a page in `tabId`.
    // `referer` is the Referer the browser sent, if any.
    request(tabId, url, { method = 'GET', status = 200, contentType = '', type = 'xmlhttprequest', headers = {}, referer, initiator = 'https://site.example' } = {}) {
      const requestId = String(++n);
      listeners.send({ tabId, requestId, url, requestHeaders: referer ? [{ name: 'Referer', value: referer }] : [] });
      const responseHeaders = Object.entries({ 'Content-Type': contentType, ...headers }).map(([name, value]) => ({ name, value: String(value) }));
      listeners.headers({ tabId, requestId, url, method, type, statusCode: status, initiator, responseHeaders });
    },
    calls,
    store,
    closeTab: (tabId) => listeners.removed(tabId),
    send: (msg) => new Promise((r) => listeners.message(msg, {}, (res) => r(JSON.parse(JSON.stringify(res))))),
    navigate: (tabId) => listeners.before({ tabId, type: 'main_frame' }),
    getItems: (tabId) => new Promise((r) => listeners.message({ cmd: 'getItems', tabId }, {}, (items) => r(JSON.parse(JSON.stringify(items))))),
    // Poll like the popup does until every non-hidden item has details.
    async settle(tabId, ms = 5000) {
      const end = Date.now() + ms;
      for (;;) {
        const items = await this.getItems(tabId);
        const kids = new Set(items.flatMap((i) => i.info?.children || []).map((u) => u.split('?')[0]));
        const pending = items.filter((i) => !i.info && !kids.has(i.url.split('?')[0]));
        if (!pending.length || Date.now() > end) return items;
        await new Promise((r) => setTimeout(r, 50));
      }
    },
  };
}

const byFile = (items) => Object.fromEntries(items.map((i) => [new URL(i.url).pathname.slice(1) + new URL(i.url).search, i.info]));

test('detection: only successful GETs of http(s) playlists, from a page in a tab', async () => {
  const bg = startBackground();
  bg.request(1, `${base}/master.m3u8`, { method: 'HEAD' });
  bg.request(1, `${base}/hi.m3u8`, { status: 404 });
  bg.request(1, `${base}/video.json`);
  bg.request(1, `${base}/stream`, { contentType: 'application/vnd.apple.mpegurl' }); // detected by its type
  bg.request(-1, `${base}/master.m3u8`); // not from a tab
  bg.request(1, `${base}/hi.m3u8`, { initiator: 'chrome-extension://test-extension' }); // our own request
  bg.request(1, 'blob:https://site.example/1234.m3u8');
  bg.request(1, 'data:application/vnd.apple.mpegurl,#EXTM3U', { contentType: 'application/vnd.apple.mpegurl' });
  assert.deepEqual((await bg.getItems(1)).map((i) => new URL(i.url).pathname), ['/stream']);
});

test('master playlist: details from the best quality, its quality playlists are not probed', async () => {
  const bg = startBackground();
  bg.request(2, `${base}/master.m3u8`);
  await bg.settle(2);
  bg.request(2, `${base}/hi.m3u8?token=abc`); // the player loading the chosen quality, with a token
  const info = byFile(await bg.settle(2));
  assert.equal(info['master.m3u8'].variants, 1);
  assert.equal(info['master.m3u8'].resolution, '1280x720');
  assert.equal(info['master.m3u8'].duration, 60);
  assert.deepEqual(info['master.m3u8'].size, { bytes: 7500000, exact: false }, 'one HEAD-measured segment × 6');
  assert.equal(info['hi.m3u8?token=abc'], undefined, 'quality playlist left alone');
});

test('size falls back to #EXT-X-BITRATE when segments cannot be measured', async () => {
  const bg = startBackground();
  bg.request(3, `${base}/tagged.m3u8`);
  const info = byFile(await bg.settle(3));
  assert.deepEqual(info['tagged.m3u8'].size, { bytes: 1500 * 1000 * 60 / 8, exact: false });
});

test('failures end with a short error, and a hanging server cannot stall the queue', async () => {
  const bg = startBackground();
  const t0 = Date.now();
  for (const f of ['hang', 'forbidden', 'page']) bg.request(4, `${base}/${f}.m3u8`);
  bg.request(4, 'http://127.0.0.1:1/dead.m3u8');
  const info = byFile(await bg.settle(4));
  assert.deepEqual(
    Object.fromEntries(Object.entries(info).map(([k, v]) => [k, v.error])),
    { 'hang.m3u8': 'Timed out', 'forbidden.m3u8': 'HTTP 403', 'page.m3u8': 'Not a playlist', 'dead.m3u8': 'Network error' }
  );
  assert.ok(Date.now() - t0 < PROBE_TIMEOUT_MS * 4, 'only the hanging probe waited for the time limit');
});

test('LL-HLS reloads with _HLS_ parameters count as one stream', async () => {
  const bg = startBackground();
  bg.request(5, `${base}/hi.m3u8?_HLS_msn=1&token=t`);
  bg.request(5, `${base}/hi.m3u8?_HLS_msn=2&token=t`);
  assert.deepEqual((await bg.getItems(5)).map((i) => i.url), [`${base}/hi.m3u8?token=t`]);
});

test('MP4 files played by a media element are detected with their size; XHR segments are not', async () => {
  const bg = startBackground();
  bg.request(6, 'https://cdn.example/clip.mp4?sig=1', { type: 'media', status: 206, headers: { 'Content-Range': 'bytes 0-1023/52428800' } });
  bg.request(6, 'https://cdn.example/clip.mp4?sig=1', { type: 'media', status: 206, headers: { 'Content-Range': 'bytes 1024-2047/52428800' } });
  bg.request(6, 'https://cdn.example/full', { type: 'media', contentType: 'video/mp4', headers: { 'Content-Length': 1000 } });
  bg.request(6, 'https://cdn.example/seg-5.mp4', { type: 'xmlhttprequest', contentType: 'video/mp4' }); // an MSE player's segment
  const items = await bg.getItems(6);
  assert.deepEqual(
    items.map((i) => [i.kind, i.url, i.info.size]),
    [
      ['file', 'https://cdn.example/clip.mp4?sig=1', { bytes: 52428800, exact: true }],
      ['file', 'https://cdn.example/full', { bytes: 1000, exact: true }],
    ]
  );
});

test('opening the popup recovers streams the page loaded before the extension was watching', async () => {
  const bg = startBackground();
  bg.calls.frames.push(
    { page: 'https://site.example/watch', entries: [[`${base}/master.m3u8`, 'fetch'], [`${base}/movie.mp4`, 'video'], ['https://cdn.example/seg-1.mp4', 'xmlhttprequest'], ['https://site.example/app.js', 'script']] },
    { page: 'https://player.example/embed', entries: [['https://player.example/live.m3u8?_HLS_msn=4', 'xmlhttprequest']] }
  );
  assert.deepEqual(await bg.getItems(9), [], 'nothing until the popup asks for a scan');
  const scanned = await bg.send({ cmd: 'getItems', tabId: 9, scan: true });
  assert.deepEqual(
    scanned.map((i) => [i.kind, i.url, i.referer]),
    [
      ['hls', `${base}/master.m3u8`, 'https://site.example/watch'],
      ['file', `${base}/movie.mp4`, 'https://site.example/watch'],
      ['hls', 'https://player.example/live.m3u8', 'https://player.example/embed'],
    ]
  );
  const info = byFile(await bg.settle(9));
  assert.deepEqual(info['movie.mp4'], { size: { bytes: 31337, exact: true } }, 'recovered file gets its size from a HEAD request');
  assert.equal(info['master.m3u8'].duration, 60, 'recovered playlist is read like a detected one');
});

test('incognito: split mode, and the incognito worker uses its own probe header rule', async () => {
  const manifest = JSON.parse(source('manifest.json'));
  assert.equal(manifest.incognito, 'split'); // downloads and fetches stay in the incognito session
  const ids = async (incognito) => {
    const bg = startBackground({ incognito });
    bg.request(7, `${base}/master.m3u8`);
    await bg.settle(7);
    return [...new Set(bg.calls.rules.flatMap((r) => [...(r.addRules || []).map((a) => a.id), ...(r.removeRuleIds || [])]))];
  };
  assert.deepEqual(await ids(false), [1]);
  assert.deepEqual(await ids(true), [2]);
});

const tick = () => new Promise((r) => setTimeout(r, 20));

test('the Referer the page sent is kept and replayed on the probe; without one, the initiator is used', async () => {
  const bg = startBackground();
  bg.request(10, `${base}/hi.m3u8`, { referer: 'https://site.example/watch?v=1' });
  bg.request(10, `${base}/master.m3u8`, { initiator: 'https://other.example' });
  const items = await bg.settle(10);
  assert.deepEqual(items.map((i) => i.referer), ['https://site.example/watch?v=1', 'https://other.example/']);
  const added = plain(bg.calls.rules.flatMap((r) => r.addRules || []));
  assert.deepEqual(added.map((a) => a.action.requestHeaders.map((h) => h.value)), [
    ['https://site.example/watch?v=1', 'https://site.example'],
    ['https://other.example/', 'https://other.example'],
  ]);
  assert.deepEqual(added[0].condition, { tabIds: [-1], initiatorDomains: ['test-extension'], resourceTypes: ['xmlhttprequest'] }, 'only our own background requests');
  const removed = plain(bg.calls.rules.filter((r) => !r.addRules).flatMap((r) => r.removeRuleIds));
  assert.deepEqual(removed, [1, 1], 'the rule is removed after each probe');
});

test("the badge counts each tab's streams; navigating, closing the tab or Clear empties the list", async () => {
  const bg = startBackground();
  const fill = async (tabId) => {
    bg.request(tabId, `${base}/hang.m3u8`);
    bg.request(tabId, `${base}/hang.m3u8`); // same stream again
    bg.request(tabId, 'https://cdn.example/clip.mp4', { type: 'media', headers: { 'Content-Length': 5 } });
    assert.equal((await bg.getItems(tabId)).length, 2);
    assert.equal(bg.calls.badges[tabId], '2');
  };
  const emptied = async (tabId) => {
    assert.deepEqual(await bg.getItems(tabId), []);
    assert.equal(bg.calls.badges[tabId], '');
    assert.equal(bg.store['tab:' + tabId], undefined, 'nothing left in session storage');
  };
  await fill(11);
  bg.navigate(11);
  await tick();
  await emptied(11);
  await fill(12);
  bg.closeTab(12);
  await tick();
  await emptied(12);
  await fill(13);
  assert.equal(await bg.send({ cmd: 'clearTab', tabId: 13 }), true);
  await emptied(13);
});

test('streams and their details survive a service-worker restart; unread ones are read after it', async () => {
  const first = startBackground();
  first.request(14, `${base}/master.m3u8`);
  await first.settle(14);
  first.request(14, `${base}/hi.m3u8`); // a quality playlist: never probed
  first.request(15, `${base}/hang.m3u8`); // still being read when the worker stops
  await first.getItems(15);

  // The worker stops; Chrome starts a new one with the same session storage.
  const second = startBackground({ store: plain(first.store) });
  const items14 = await second.getItems(14);
  assert.deepEqual(items14.map((i) => new URL(i.url).pathname), ['/master.m3u8', '/hi.m3u8']);
  assert.equal(items14[0].info.duration, 60, 'details kept, not read again');
  const before = second.calls.rules.length;
  const items15 = byFile(await second.settle(15));
  assert.equal(items15['hang.m3u8'].error, 'Timed out', 'the restored stream is probed by the new worker');
  assert.ok(second.calls.rules.length > before);
  assert.equal(byFile(await second.getItems(14))['hi.m3u8'], undefined, 'quality playlist of a known master is still not probed');
});

test('the tab the popup is showing is probed first', async () => {
  const bg = startBackground();
  bg.request(16, `${base}/hang.m3u8?a`);
  bg.request(16, `${base}/hang.m3u8?b`);
  bg.request(17, `${base}/hi.m3u8`);
  // The popup opens on tab 17 while tab 16's first probe is running.
  const t0 = Date.now();
  const info17 = byFile(await bg.settle(17));
  assert.equal(info17['hi.m3u8'].duration, 60);
  assert.ok(Date.now() - t0 < PROBE_TIMEOUT_MS * 2, 'waited for one hanging probe, not two');
  const info16 = byFile(await bg.getItems(16));
  assert.equal(info16['hang.m3u8?b'], undefined, "tab 16's second stream is still waiting");
});

test('an MP4 first seen without a size gets it from a later range request', async () => {
  const bg = startBackground();
  bg.request(18, `${base}/hang.mp4`, { type: 'media' }); // no size in the headers: a probe is queued (and hangs)
  assert.equal((await bg.getItems(18))[0].info, undefined);
  bg.request(18, `${base}/hang.mp4`, { type: 'media', status: 206, headers: { 'Content-Range': 'bytes 100-199/4096' } });
  await tick();
  assert.deepEqual((await bg.getItems(18))[0].info, { size: { bytes: 4096, exact: true } });
});

