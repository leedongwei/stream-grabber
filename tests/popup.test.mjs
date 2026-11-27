// Popup tests: popup.js runs in a VM with a tiny stand-in DOM and Chrome APIs.
// Covers what the Download buttons do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Just enough DOM for el() and $(): elements are plain objects with children.
function fakeElement(tag) {
  return {
    tag,
    children: [],
    append(...kids) {
      this.children.push(...kids);
    },
    replaceChildren(...kids) {
      this.children = kids;
    },
  };
}

const findAll = (node, pred, out = []) => {
  if (node && typeof node === 'object') {
    if (pred(node)) out.push(node);
    for (const k of node.children || []) findAll(k, pred, out);
  }
  return out;
};

// Opens the popup on a tab whose detected streams are `items`, and records what it asks Chrome to do.
async function openPopup(items) {
  const calls = { created: [], messages: [], downloads: [] };
  const byId = new Map(['list', 'empty', 'toast', 'clear'].map((id) => [id, fakeElement('div')]));
  const ctx = vm.createContext({
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval: () => 0, // no periodic refresh in tests
    document: { querySelector: (s) => byId.get(s.slice(1)), createElement: fakeElement },
    navigator: { clipboard: { writeText: async () => {} } },
    chrome: {
      runtime: {
        id: 'test-extension',
        getURL: (p) => 'chrome-extension://test-extension/' + p,
        sendMessage: async (msg) => (calls.messages.push(msg), msg.cmd === 'getItems' ? items : undefined),
      },
      tabs: {
        query: async () => [{ id: 5, windowId: 77, title: 'Page Title' }],
        create: async (o) => void calls.created.push(o),
      },
      downloads: { download: async (o) => (calls.downloads.push(o), 1) },
    },
  });
  for (const f of ['util.js', 'dom.js', 'popup.js']) vm.runInContext(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), ctx, { filename: f });
  // Wait for the first refresh() to render.
  for (let i = 0; i < 20 && !byId.get('list').children.length; i++) await new Promise((r) => setTimeout(r, 0));
  const download = findAll(byId.get('list'), (n) => n.tag === 'button' && n.textContent === 'Download');
  return { calls, download };
}

test('MP4 Download opens the download page in the tab\'s window, not Chrome\'s downloader', async () => {
  const item = {
    kind: 'file',
    key: 'file:https://cdn.example/clip.mp4?sig=1',
    url: 'https://cdn.example/clip.mp4?sig=1',
    referer: 'https://site.example/watch',
    time: 1,
    info: { size: { bytes: 52428800, exact: true } },
  };
  const { calls, download } = await openPopup([item]);
  assert.equal(download.length, 1);
  await download[0].onclick({ target: download[0] });

  assert.equal(calls.created.length, 1, 'opens one tab');
  assert.equal(calls.created[0].windowId, 77, 'in the window of the tab the stream came from');
  const page = new URL(calls.created[0].url);
  assert.equal(calls.created[0].url.split('?')[0], 'chrome-extension://test-extension/download.html');
  assert.deepEqual(Object.fromEntries(page.searchParams), {
    kind: 'file',
    url: 'https://cdn.example/clip.mp4?sig=1',
    referer: 'https://site.example/watch',
    title: 'Page Title',
    size: '52428800',
  });
  assert.deepEqual(calls.downloads, [], "Chrome's downloader is not used");
  assert.deepEqual(
    calls.messages.map((m) => m.cmd),
    ['getItems'],
    'no download is handed to the service worker'
  );
});

test('MP4 Download with an unknown size leaves size empty', async () => {
  const { calls, download } = await openPopup([{ kind: 'file', key: 'f', url: 'https://cdn.example/v.mp4', time: 1 }]);
  await download[0].onclick({ target: download[0] });
  const params = new URL(calls.created[0].url).searchParams;
  assert.equal(params.get('size'), '');
  assert.equal(params.get('referer'), '');
});
