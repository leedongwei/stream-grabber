// Service-worker tests: background.js runs in a VM with stand-in Chrome APIs,
// against a local HTTP server. Covers detection filters, the probe queue,
// time limits and the short error messages the popup shows.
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
function startBackground() {
  const ctx = vm.createContext({ fetch, AbortSignal, URL, TextDecoder, setTimeout, console: { warn() {}, log() {} } });
  // The stubs are created inside the VM so their promises belong to the same realm as
  // background.js, as in Chrome (cross-realm awaits take extra microtask turns).
  const listeners = vm.runInContext(
    `const listeners = {};
     const store = {};
     const on = (name) => ({ addListener: (fn) => (listeners[name] = fn) });
     globalThis.chrome = {
       runtime: { id: 'test-extension', onMessage: on('message') },
       storage: { session: { get: async () => ({ ...store }), set: async (o) => void Object.assign(store, o), remove: async (k) => void delete store[k] } },
       action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
       webRequest: { onSendHeaders: on('send'), onHeadersReceived: on('headers'), onErrorOccurred: on('error'), onBeforeRequest: on('before') },
       tabs: { TAB_ID_NONE: -1, onRemoved: on('removed') },
       declarativeNetRequest: { updateSessionRules: async () => {} },
     };
     listeners;`,
    ctx
  );
  const load = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  ctx.importScripts = (...files) => files.forEach((f) => vm.runInContext(load(f), ctx));
  vm.runInContext(load('background.js').replace(/PROBE_TIMEOUT_MS = \d+/, `PROBE_TIMEOUT_MS = ${PROBE_TIMEOUT_MS}`), ctx);

  let n = 0;
  return {
    // Simulate the browser fetching a URL from a page in `tabId`.
    request(tabId, url, { method = 'GET', status = 200, contentType = '' } = {}) {
      listeners.headers({ tabId, requestId: String(++n), url, method, statusCode: status, initiator: 'https://site.example', responseHeaders: [{ name: 'Content-Type', value: contentType }] });
    },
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
