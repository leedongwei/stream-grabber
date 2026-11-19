/* global $, el, fmtDur, fmtSize, nameFromUrl, safeName, stripQuery, shortUrl, downloadPageUrl */
let tab;
let lastJson = '';

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 1600);
}

const displayName = (it) => it.info?.title || tab?.title || nameFromUrl(it.url) || 'video';

function hlsFacts(info) {
  if (!info) return []; // details appear once the playlist has been read
  if (info.error) return [el('span', { className: 'muted', textContent: info.error, title: 'Could not read the playlist details' })];
  return [
    info.resolution && el('span', { className: 'pill', textContent: info.resolution.replace('x', '×') }),
    el('span', { textContent: info.live ? 'Live' : fmtDur(info.duration) }),
    sizeFact(info.size),
    info.variants > 1 && el('span', { textContent: `${info.variants} qualities` }),
    info.encrypted && el('span', { textContent: 'AES-128' }),
  ];
}

const sizeFact = (size) => size && el('span', { textContent: fmtSize(size), title: size.exact ? 'Exact size' : 'Estimated size' });

// Shared card frame; each kind supplies its tag, facts, extra rows and buttons.
function card(it, { tag, facts, extra, buttons, split }) {
  const name = displayName(it);
  return el(
    'div',
    { className: 'card' },
    el('div', { className: 'top' }, el('span', { className: `tag ${it.kind}`, textContent: tag }), el('span', { className: 'name', textContent: name, title: name })),
    el('div', { className: 'facts' }, ...facts),
    extra,
    el('div', { className: 'url', textContent: shortUrl(it.url), title: it.url }),
    el('div', { className: split ? 'actions split' : 'actions end' }, ...buttons)
  );
}

function hlsCard(it) {
  const open = () => chrome.tabs.create({ windowId: tab?.windowId, url: downloadPageUrl({ kind: 'hls', url: it.url, referer: it.referer || '', title: tab?.title || '' }) });
  const ffmpeg = `ffmpeg ${it.referer ? `-referer "${it.referer}" ` : ''}-i "${it.url}" -c copy "${safeName(displayName(it))}.mp4"`;
  const copyFfmpeg = async () => {
    await navigator.clipboard.writeText(ffmpeg);
    toast('ffmpeg command copied');
  };
  const drm = it.info?.drm;
  return card(it, {
    tag: 'HLS',
    facts: hlsFacts(it.info),
    extra: drm && el('div', { className: 'err', textContent: `DRM protected (${drm}) — can't be downloaded.` }),
    split: true,
    buttons: [
      el('button', { textContent: 'Copy ffmpeg', onclick: copyFfmpeg }),
      el('button', { className: 'primary', textContent: 'Download', disabled: !!drm, onclick: open }),
    ],
  });
}

// A plain MP4 file: Chrome downloads it directly, no conversion needed.
function fileCard(it) {
  const download = async (e) => {
    e.target.disabled = true;
    const res = await chrome.runtime.sendMessage({ cmd: 'downloadFile', tabId: tab.id, key: it.key, name: displayName(it) });
    toast(res?.ok ? 'Download started' : `Download failed: ${res?.error || 'unknown error'}`);
    e.target.disabled = false;
  };
  return card(it, {
    tag: 'MP4',
    facts: [sizeFact(it.info?.size)],
    buttons: [el('button', { className: 'primary', textContent: 'Download', onclick: download })],
  });
}

const CARDS = { hls: hlsCard, file: fileCard };

function render(items) {
  const json = JSON.stringify(items) + tab?.title;
  if (json === lastJson) return;
  lastJson = json;

  // A master playlist's variant/audio playlists are loaded by the player too;
  // hide those so each video shows up once.
  const children = new Set(items.flatMap((it) => it.info?.children || []).map(stripQuery));
  const visible = items.filter((it) => !children.has(stripQuery(it.url))).sort((a, b) => a.time - b.time);

  $('#list').replaceChildren(...visible.map((it) => CARDS[it.kind](it)));
  $('#empty').hidden = visible.length > 0;
}

async function refresh() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  // The first request also recovers streams the page loaded before the extension was watching.
  const items = await chrome.runtime.sendMessage({ cmd: 'getItems', tabId: tab.id, scan: !refresh.scanned });
  refresh.scanned = true;
  render(items || []);
}

$('#clear').onclick = async () => {
  if (!tab) return;
  await chrome.runtime.sendMessage({ cmd: 'clearTab', tabId: tab.id });
  lastJson = '';
  refresh();
};
refresh();
setInterval(refresh, 1000);
