// Download page tests: download.js runs in a VM with a stand-in DOM and Chrome APIs,
// against a local HTTP server. Covers moving the tab to the front once a download starts.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import vm from 'node:vm';

const MP4 = new Uint8Array(1000).fill(7);
const SEG = new Uint8Array(188 * 4).fill(0xff); // not real MPEG-TS, so it's saved as .ts without remuxing

let server;
let base;
before(async () => {
  server = http.createServer((req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/movie.mp4') return res.writeHead(200, { 'Content-Length': MP4.length }).end(MP4);
    if (path === '/media.m3u8') return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nseg0.ts\n#EXTINF:10,\nseg1.ts\n#EXT-X-ENDLIST\n');
    if (/^\/seg\d\.ts$/.test(path)) return res.writeHead(200, { 'Content-Length': SEG.length }).end(req.method === 'HEAD' ? undefined : SEG);
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

// Elements are created on first lookup and keep whatever the page sets on them.
function fakeElement(tag = 'div') {
  return {
    tag,
    value: '',
    textContent: '',
    children: [],
    dataset: {},
    classList: { add() {}, remove() {} },
    append(...kids) {
      this.children.push(...kids);
    },
    appendChild(kid) {
      this.children.push(kid);
      return kid;
    },
    replaceChildren(...kids) {
      this.children = kids;
    },
    addEventListener() {},
  };
}

const settle = () => new Promise((r) => setTimeout(r, 5));

// Opens the download page in a tab at `tabIndex`, and records what it asks Chrome to do.
// `picker` stands in for showSaveFilePicker; without one, files go through Chrome's downloader.
async function openPage(query, { tabIndex = 4, move, picker } = {}) {
  const calls = { moved: [], downloads: [] };
  const byId = new Map();
  const ctx = vm.createContext({
    URL,
    URLSearchParams,
    Blob,
    TextDecoder,
    AbortController,
    AbortSignal,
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
    addEventListener() {},
    chrome: {
      tabs: {
        getCurrent: async () => ({ id: 42, index: tabIndex, windowId: 1 }),
        move: move || (async (id, props) => void calls.moved.push({ id, ...props })),
      },
      downloads: { download: async (o) => (calls.downloads.push(o), 1) },
      declarativeNetRequest: { updateSessionRules: async () => {} },
    },
  });
  vm.runInContext('globalThis.window = globalThis;', ctx);
  if (picker) ctx.showSaveFilePicker = picker;
  for (const f of ['util.js', 'dom.js', 'hls.js', 'remux.js', 'download.js']) {
    vm.runInContext(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), ctx, { filename: f });
  }
  const $ = (id) => ctx.document.querySelector('#' + id);
  // Wait until the page is ready to download.
  for (let i = 0; i < 200 && $('start').disabled !== false; i++) await settle();
  assert.equal($('start').disabled, false, 'Download button never enabled');
  return { calls, $ };
}

async function download($) {
  $('start').onclick();
  for (let i = 0; i < 200 && !/complete|Failed|Cancelled/.test($('stats').textContent); i++) await settle();
  return $('stats').textContent;
}

const logText = ($) => $('log').children.map((n) => n.textContent).join('\n');

test('an MP4 download moves its tab to the far left', async () => {
  const { calls, $ } = await openPage({ kind: 'file', url: `${base}/movie.mp4`, title: 'Movie' });
  $('conc').value = '1';
  assert.deepEqual(calls.moved, [], 'the tab stays put until the download starts');
  assert.match(await download($), /complete/);
  assert.deepEqual(calls.moved, [{ id: 42, index: 0 }]);
  assert.equal(calls.downloads.length, 1);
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
