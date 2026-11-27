// Popup tests: popup.js runs in a VM with a tiny stand-in DOM and Chrome APIs.
// Covers what each card shows and what its buttons do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { runScripts, fakeElement, findAll, texts, waitFor } from './fixtures/vm.mjs';

// Opens the popup on a tab whose detected streams are `items`, and records what it asks Chrome to do.
async function openPopup(items, { title = 'Page Title' } = {}) {
  const calls = { created: [], messages: [], downloads: [], clipboard: [] };
  const byId = new Map(['list', 'empty', 'toast', 'clear'].map((id) => [id, fakeElement('div')]));
  const ctx = vm.createContext({
    URL,
    URLSearchParams,
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), // the toast timer must not keep the test alive
    clearTimeout,
    setInterval: () => 0, // no periodic refresh in tests
    document: { querySelector: (s) => byId.get(s.slice(1)), createElement: fakeElement },
    navigator: { clipboard: { writeText: async (t) => void calls.clipboard.push(t) } },
    chrome: {
      runtime: {
        id: 'test-extension',
        getURL: (p) => 'chrome-extension://test-extension/' + p,
        sendMessage: async (msg) => (calls.messages.push(msg), msg.cmd === 'getItems' ? items : undefined),
      },
      tabs: {
        query: async () => [{ id: 5, windowId: 77, title }],
        create: async (o) => void calls.created.push(o),
      },
      downloads: { download: async (o) => (calls.downloads.push(o), 1) },
    },
  });
  runScripts(ctx, ['util.js', 'dom.js', 'popup.js']);
  await waitFor(() => byId.get('empty').hidden !== undefined, { ms: 0 }); // the first refresh() has rendered
  const list = byId.get('list');
  const buttons = (label) => findAll(list, (n) => n.tag === 'button' && n.textContent === label);
  return { calls, download: buttons('Download'), buttons, list, $: (id) => byId.get(id) };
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

const cards = (list) => list.children;
const byClass = (node, cls) => findAll(node, (n) => (n.className || '').split(' ').includes(cls));
const hls = (url, info, extra = {}) => ({ kind: 'hls', key: 'hls:' + url, url, referer: 'https://site.example/watch', info, ...extra });

test('a master playlist hides its quality and audio playlists; cards are in detection order', async () => {
  const master = hls('https://cdn.example/master.m3u8?t=1', { master: true, children: ['https://cdn.example/hi.m3u8', 'https://cdn.example/aud.m3u8'], duration: 60 }, { time: 2 });
  const items = [
    hls('https://cdn.example/hi.m3u8?token=x', undefined, { time: 3 }), // same playlist, player added a token
    master,
    hls('https://cdn.example/aud.m3u8', undefined, { time: 4 }),
    hls('https://other.example/first.m3u8', undefined, { time: 1 }),
  ];
  const { list, $ } = await openPopup(items);
  assert.deepEqual(cards(list).map((c) => byClass(c, 'url')[0].title), ['https://other.example/first.m3u8', 'https://cdn.example/master.m3u8?t=1']);
  assert.equal($('empty').hidden, true);
});

test('nothing detected: the empty message shows', async () => {
  const { list, $ } = await openPopup([]);
  assert.deepEqual(list.children, []);
  assert.equal($('empty').hidden, false);
});

test('HLS card: name, facts and short URL', async () => {
  const info = { title: 'Manifest Title', resolution: '1920x1080', duration: 3725, size: { bytes: 1536 * 1024 * 1024, exact: false }, variants: 4, encrypted: true };
  const { list } = await openPopup([hls('https://cdn.example/a/b/index.m3u8?x=1', info, { time: 1 })]);
  const c = cards(list)[0];
  assert.equal(byClass(c, 'name')[0].textContent, 'Manifest Title', 'title from the manifest beats the tab title');
  assert.equal(byClass(c, 'tag')[0].textContent, 'HLS');
  assert.deepEqual(texts(byClass(c, 'facts')[0]), ['1920×1080', '1:02:05', '≈ 1.5 GB', '4 qualities', 'AES-128']);
  assert.equal(byClass(c, 'facts')[0].children[2].title, 'Estimated size');
  assert.equal(byClass(c, 'url')[0].textContent, 'https://cdn.example/…/index.m3u8');
});

test('HLS card: live streams, read errors, and not-yet-read playlists', async () => {
  const { list } = await openPopup([
    hls('https://cdn.example/live.m3u8', { live: true, duration: 30 }, { time: 1 }),
    hls('https://cdn.example/bad.m3u8', { error: 'HTTP 403' }, { time: 2 }),
    hls('https://cdn.example/new.m3u8', undefined, { time: 3 }),
  ]);
  const facts = cards(list).map((c) => texts(byClass(c, 'facts')[0]));
  assert.deepEqual(facts, [['Live'], ['HTTP 403'], []]);
});

test('HLS card with DRM: Download is disabled and the reason is shown', async () => {
  const { list, download } = await openPopup([hls('https://cdn.example/drm.m3u8', { duration: 10, drm: 'SAMPLE-AES' }, { time: 1 })]);
  assert.equal(download[0].disabled, true);
  assert.equal(byClass(cards(list)[0], 'err')[0].textContent, "DRM protected (SAMPLE-AES) — can't be downloaded.");
});

test('HLS Download opens the download page with the stream, its Referer and the tab title', async () => {
  const { calls, download } = await openPopup([hls('https://cdn.example/master.m3u8?t=1', { duration: 10, title: 'Manifest Title' }, { time: 1 })]);
  assert.equal(download[0].disabled, false);
  await download[0].onclick();
  assert.equal(calls.created[0].windowId, 77);
  assert.deepEqual(Object.fromEntries(new URL(calls.created[0].url).searchParams), {
    kind: 'hls',
    url: 'https://cdn.example/master.m3u8?t=1',
    referer: 'https://site.example/watch',
    title: 'Page Title',
  });
});

test('Copy ffmpeg copies a command with the Referer and a safe file name', async () => {
  const { calls, buttons, $ } = await openPopup([hls('https://cdn.example/v.m3u8?t=1', { duration: 10 }, { time: 1 })], { title: 'Ep 1: "Pilot"' });
  await buttons('Copy ffmpeg')[0].onclick();
  assert.deepEqual(calls.clipboard, ['ffmpeg -referer "https://site.example/watch" -i "https://cdn.example/v.m3u8?t=1" -c copy "Ep 1_ _Pilot_.mp4"']);
  assert.equal($('toast').textContent, 'ffmpeg command copied');
  assert.equal($('toast').hidden, false);
});

test('Copy ffmpeg without a Referer leaves the option out', async () => {
  const { calls, buttons } = await openPopup([hls('https://cdn.example/v.m3u8', { duration: 10 }, { time: 1, referer: '' })], { title: 'Show' });
  await buttons('Copy ffmpeg')[0].onclick();
  assert.deepEqual(calls.clipboard, ['ffmpeg -i "https://cdn.example/v.m3u8" -c copy "Show.mp4"']);
});

test('MP4 card: exact size, and the name falls back to the URL when the tab has no title', async () => {
  const { list } = await openPopup([{ kind: 'file', key: 'f', url: 'https://cdn.example/videos/Big_Buck_Bunny.mp4', time: 1, info: { size: { bytes: 1048576, exact: true } } }], { title: '' });
  const c = cards(list)[0];
  assert.equal(byClass(c, 'tag')[0].textContent, 'MP4');
  assert.equal(byClass(c, 'name')[0].textContent, 'Big Buck Bunny');
  assert.deepEqual(texts(byClass(c, 'facts')[0]), ['1.0 MB']);
  assert.equal(byClass(c, 'facts')[0].children[0].title, 'Exact size');
});

test('Clear asks the service worker to empty the tab', async () => {
  const { calls, $ } = await openPopup([]);
  await $('clear').onclick();
  await new Promise((r) => setTimeout(r, 0)); // the list refreshes right after
  assert.deepEqual(calls.messages.map((m) => [m.cmd, m.tabId]).slice(0, 2), [['getItems', 5], ['clearTab', 5]]);
  assert.equal(calls.messages[0].scan, true, 'the first request also scans the page');
  assert.equal(calls.messages[2]?.scan, false, 'later requests do not');
});
