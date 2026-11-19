/* global $, el, fmtDur, fmtSize, nameFromUrl, safeName, stripQuery, shortUrl */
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

function facts(info) {
  if (!info) return []; // details appear once the playlist has been read
  if (info.error) {
    return [el('span', { className: 'muted', textContent: info.error, title: 'Could not read the playlist details' })];
  }
  return [
    info.resolution && el('span', { className: 'pill', textContent: info.resolution.replace('x', '×') }),
    el('span', { textContent: info.live ? 'Live' : fmtDur(info.duration) }),
    info.size && el('span', { textContent: fmtSize(info.size), title: info.size.exact ? 'Exact size' : 'Estimated size' }),
    info.variants > 1 && el('span', { textContent: `${info.variants} qualities` }),
    info.encrypted && el('span', { textContent: 'AES-128' }),
  ];
}

function card(it) {
  const name = displayName(it);
  const open = () => {
    const q = new URLSearchParams({ url: it.url, referer: it.referer || '', title: tab?.title || '' });
    chrome.tabs.create({ url: chrome.runtime.getURL('download.html') + '?' + q });
  };
  const ffmpeg = `ffmpeg ${it.referer ? `-referer "${it.referer}" ` : ''}-i "${it.url}" -c copy "${safeName(name)}.mp4"`;
  const copyFfmpeg = async () => {
    await navigator.clipboard.writeText(ffmpeg);
    toast('ffmpeg command copied');
  };
  const drm = it.info?.drm;

  return el(
    'div',
    { className: 'card' },
    el('div', { className: 'top' }, el('span', { className: 'tag hls', textContent: 'HLS' }), el('span', { className: 'name', textContent: name, title: name })),
    el('div', { className: 'facts' }, ...facts(it.info)),
    drm && el('div', { className: 'err', textContent: `DRM protected (${drm}) — can't be downloaded.` }),
    el('div', { className: 'url', textContent: shortUrl(it.url), title: it.url }),
    el(
      'div',
      { className: 'actions split' },
      el('button', { textContent: 'Copy ffmpeg', onclick: copyFfmpeg }),
      el('button', { className: 'primary', textContent: 'Download', disabled: !!drm, onclick: open })
    )
  );
}

function render(items) {
  const json = JSON.stringify(items) + tab?.title;
  if (json === lastJson) return;
  lastJson = json;

  // A master playlist's variant/audio playlists are loaded by the player too;
  // hide those so each video shows up once.
  const children = new Set(items.flatMap((it) => it.info?.children || []).map(stripQuery));
  const visible = items.filter((it) => !children.has(stripQuery(it.url))).sort((a, b) => a.time - b.time);

  $('#list').replaceChildren(...visible.map(card));
  $('#empty').hidden = visible.length > 0;
}

async function refresh() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  const items = await chrome.runtime.sendMessage({ cmd: 'getItems', tabId: tab.id });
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
