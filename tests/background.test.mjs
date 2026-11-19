// Service-worker tests: background.js runs in a VM with stand-in Chrome APIs,
// against a local HTTP server. Covers detection filters, the probe queue,
// time limits, the short error messages the popup shows, and MP4 downloads.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import vm from 'node:vm';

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
function startBackground({ incognito = false } = {}) {
  const ctx = vm.createContext({ fetch, AbortSignal, URL, URLSearchParams, TextDecoder, setTimeout, console: { warn() {}, log() {} } });
  // The stubs are created inside the VM so their promises belong to the same realm as
  // background.js, as in Chrome (cross-realm awaits take extra microtask turns).
  const { listeners, calls } = vm.runInContext(
    `const listeners = {};
     const store = {};
     const calls = { downloads: [], rules: [], tabs: [], erased: [], downloadState: {}, frames: [] };
     const on = (name) => ({ addListener: (fn) => (listeners[name] = fn) });
     globalThis.chrome = {
       extension: { inIncognitoContext: ${incognito} },
       runtime: { id: 'test-extension', getURL: (p) => 'chrome-extension://test-extension/' + p, onMessage: on('message') },
       storage: { session: { get: async () => ({ ...store }), set: async (o) => void Object.assign(store, o), remove: async (k) => void delete store[k] } },
       action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
       webRequest: { onSendHeaders: on('send'), onHeadersReceived: on('headers'), onErrorOccurred: on('error'), onBeforeRequest: on('before') },
       tabs: { TAB_ID_NONE: -1, onRemoved: on('removed'), get: async (id) => ({ id, windowId: 900 + id }), create: async (o) => void calls.tabs.push(o) },
       declarativeNetRequest: { updateSessionRules: async (r) => void calls.rules.push(r) },
       scripting: { executeScript: async () => calls.frames.map((result) => ({ result })) },
       downloads: {
         download: async (o) => (calls.downloads.push(o), 42),
         search: async ({ id }) => [{ id, ...calls.downloadState }],
         erase: async ({ id }) => void calls.erased.push(id),
         onChanged: on('downloadChanged'),
       },
     };
     ({ listeners, calls });`,
    ctx
  );
  const load = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  ctx.importScripts = (...files) => files.forEach((f) => vm.runInContext(load(f), ctx));
  vm.runInContext(load('background.js').replace(/PROBE_TIMEOUT_MS = \d+/, `PROBE_TIMEOUT_MS = ${PROBE_TIMEOUT_MS}`), ctx);

  let n = 0;
  return {
    // Simulate the browser fetching a URL from a page in `tabId`.
    request(tabId, url, { method = 'GET', status = 200, contentType = '', type = 'xmlhttprequest', headers = {} } = {}) {
      const responseHeaders = Object.entries({ 'Content-Type': contentType, ...headers }).map(([name, value]) => ({ name, value: String(value) }));
      listeners.headers({ tabId, requestId: String(++n), url, method, type, statusCode: status, initiator: 'https://site.example', responseHeaders });
    },
    calls,
    send: (msg) => new Promise((r) => listeners.message(msg, {}, (res) => r(JSON.parse(JSON.stringify(res))))),
    downloadChanged: (delta) => listeners.downloadChanged(delta),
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

test('only GET playlist responses are detected', async () => {
  const bg = startBackground();
  bg.request(1, `${base}/master.m3u8`, { method: 'HEAD' });
  bg.request(1, `${base}/hi.m3u8`, { status: 404 });
  bg.request(1, `${base}/video.json`);
  bg.request(1, `${base}/stream`, { contentType: 'application/vnd.apple.mpegurl' });
  bg.request(-1, `${base}/master.m3u8`); // not from a tab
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

test('LL-HLS reloads with _HLS_ parameters count as one stream; navigation clears the tab', async () => {
  const bg = startBackground();
  bg.request(5, `${base}/hi.m3u8?_HLS_msn=1&token=t`);
  bg.request(5, `${base}/hi.m3u8?_HLS_msn=2&token=t`);
  assert.deepEqual((await bg.getItems(5)).map((i) => i.url), [`${base}/hi.m3u8?token=t`]);
  bg.navigate(5);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(await bg.getItems(5), []);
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

test('MP4 download uses chrome.downloads; nothing else happens when it succeeds', async () => {
  const bg = startBackground();
  bg.request(7, 'https://cdn.example/clip.mp4', { type: 'media', status: 206, headers: { 'Content-Range': 'bytes 0-1/10' } });
  const [item] = await bg.getItems(7);
  assert.deepEqual(await bg.send({ cmd: 'downloadFile', tabId: 7, key: item.key, name: 'My: Video' }), { ok: true });
  assert.deepEqual(JSON.parse(JSON.stringify(bg.calls.downloads)), [{ url: 'https://cdn.example/clip.mp4', filename: 'My_ Video.mp4', conflictAction: 'uniquify' }]);

  bg.calls.downloadState.error = undefined;
  await bg.downloadChanged({ id: 42, state: { current: 'complete' } });
  assert.deepEqual([bg.calls.tabs, bg.calls.erased].map((a) => a.length), [0, 0]);
  assert.deepEqual(await bg.send({ cmd: 'downloadFile', tabId: 7, key: 'file:gone', name: 'x' }), { ok: false, error: 'Stream no longer available' });
});

test('when the server refuses the direct download, the download page takes over with the Referer', async () => {
  const bg = startBackground();
  bg.request(8, 'https://cdn.example/clip.mp4?sig=1', { type: 'media', status: 206, headers: { 'Content-Range': 'bytes 0-1/5000' } });
  const [item] = await bg.getItems(8);
  await bg.send({ cmd: 'downloadFile', tabId: 8, key: item.key, name: 'Clip' });

  bg.calls.downloadState.error = 'SERVER_FORBIDDEN';
  await bg.downloadChanged({ id: 42, state: { current: 'interrupted' } });
  assert.deepEqual(JSON.parse(JSON.stringify(bg.calls.erased)), [42], 'failed entry removed from Chrome\'s list');
  assert.equal(bg.calls.tabs[0].windowId, 908, 'opens in the window of the tab the stream came from');
  const page = new URL(bg.calls.tabs[0].url);
  assert.equal(page.pathname, '/download.html');
  assert.deepEqual(Object.fromEntries(page.searchParams), {
    kind: 'file',
    url: 'https://cdn.example/clip.mp4?sig=1',
    referer: 'https://site.example/',
    title: 'Clip',
    size: '5000',
    reason: 'SERVER_FORBIDDEN',
  });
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
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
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
