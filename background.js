// Stream Grabber — service worker.
// Watches network traffic for HLS playlists, then reads each one in the
// background to work out duration, quality, size and a title. State is kept
// per tab and mirrored into chrome.storage.session so it survives
// service-worker restarts.

importScripts('util.js', 'hls.js');
/* global parseM3U8, summarize, measureSize, stripQuery, shortError, setRefererRule, removeRule */

const tabs = new Map(); // tabId -> Map(key -> item)
const referers = new Map(); // requestId -> Referer header value
const queue = []; // pending probes: { tabId, key }
const queued = new Set(); // `${tabId}|${key}` for queue entries and the running probe
let pumping = false;
let focusTabId = null; // tab the popup is showing; its items are probed first
let loaded = null;

const PROBE_RULE_ID = 1; // see setRefererRule in util.js for the id ranges
const PROBE_TIMEOUT_MS = 5000; // whole probe, all requests included

function load() {
  if (!loaded) {
    loaded = chrome.storage.session.get(null).then((all) => {
      for (const [k, v] of Object.entries(all)) {
        if (k.startsWith('tab:')) tabs.set(Number(k.slice(4)), new Map(Object.entries(v)));
      }
    });
  }
  return loaded;
}

function persist(tabId) {
  const m = tabs.get(tabId);
  if (!m || m.size === 0) return chrome.storage.session.remove('tab:' + tabId);
  return chrome.storage.session.set({ ['tab:' + tabId]: Object.fromEntries(m) });
}

function updateBadge(tabId) {
  const n = tabs.get(tabId)?.size || 0;
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#e5484d' }).catch(() => {});
}

async function addItem(tabId, item) {
  await load();
  let m = tabs.get(tabId);
  if (!m) tabs.set(tabId, (m = new Map()));
  if (m.has(item.key)) return;
  m.set(item.key, { time: Date.now(), ...item });
  persist(tabId);
  updateBadge(tabId);
  enqueueProbe(tabId, item.key);
}

async function clearTab(tabId) {
  await load();
  tabs.delete(tabId);
  await persist(tabId);
  updateBadge(tabId);
}

// ---------------------------------------------------------------------------
// Probing: read the playlist to get duration, size, title, etc.
// ---------------------------------------------------------------------------

async function getText(url, signal) {
  const r = await fetch(url, { credentials: 'include', signal });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.text();
}

// Probes run one at a time so a single session rule can carry the right Referer.
async function withReferer(referer, fn) {
  if (referer) {
    const condition = { tabIds: [chrome.tabs.TAB_ID_NONE], initiatorDomains: [chrome.runtime.id], resourceTypes: ['xmlhttprequest'] };
    await setRefererRule(PROBE_RULE_ID, referer, condition).catch(() => {});
  }
  try {
    return await fn();
  } finally {
    if (referer) removeRule(PROBE_RULE_ID);
  }
}

async function probe(tabId, key) {
  const item = tabs.get(tabId)?.get(key);
  if (!item) return;
  let info;
  // One deadline for the whole probe: every request is aborted when it hits,
  // so the probe always finishes (and cleans up its header rule) before the next starts.
  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  try {
    info = await withReferer(item.referer, async () => {
      const root = parseM3U8(await getText(item.url, signal), item.url);
      if (root.type === 'master') {
        const best = root.variants[0];
        if (!best) throw new Error('Master playlist has no variants');
        const media = parseM3U8(await getText(best.url, signal), best.url);
        return {
          master: true,
          variants: root.variants.length,
          resolution: best.resolution,
          children: [...root.variants.map((v) => v.url), ...root.media.filter((m) => m.url).map((m) => m.url)],
          title: root.title || media.title || null,
          ...summarize(media),
          size: await measureSize(media, best.avgBandwidth || best.bandwidth, signal),
        };
      }
      return { master: false, title: root.title || null, ...summarize(root), size: await measureSize(root, 0, signal) };
    });
  } catch (e) {
    info = { error: signal.aborted ? 'Timed out' : shortError(e) };
    console.warn('[Stream Grabber] probe failed:', item.url, info.error, e);
  }
  const cur = tabs.get(tabId)?.get(key);
  if (!cur) return; // tab navigated away meanwhile
  cur.info = info;
  persist(tabId);
}

// A quality / audio playlist of a master we've already read: hidden in the
// popup, so there's no point reading it. Players often add tokens to these
// URLs, so compare without the query string.
function isChild(tabId, url) {
  const target = stripQuery(url);
  for (const it of tabs.get(tabId)?.values() || []) {
    if (it.info?.children?.some((c) => stripQuery(c) === target)) return true;
  }
  return false;
}

function enqueueProbe(tabId, key) {
  const id = tabId + '|' + key;
  if (queued.has(id)) return;
  queued.add(id);
  queue.push({ tabId, key, id });
  pump();
}

// Probes run one at a time (they share one header rule). The tab the popup
// is showing goes first; children of known masters are skipped.
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length) {
      let i = queue.findIndex((j) => j.tabId === focusTabId);
      if (i < 0) i = 0;
      const job = queue.splice(i, 1)[0];
      const item = tabs.get(job.tabId)?.get(job.key);
      if (item && !item.info && !isChild(job.tabId, item.url)) {
        try {
          await probe(job.tabId, job.key);
        } catch (e) {
          console.warn('[Stream Grabber] probe crashed:', e);
        }
      }
      queued.delete(job.id);
    }
  } finally {
    pumping = false;
  }
}

// LL-HLS players re-request the same playlist with changing _HLS_* query
// parameters; treat those as one stream.
function canonicalUrl(url) {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (k.startsWith('_HLS_')) u.searchParams.delete(k);
    return u.href;
  } catch {
    return url;
  }
}

// ---------------------------------------------------------------------------
// HLS detection via webRequest
// ---------------------------------------------------------------------------

const FILTER = { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other'] };

// Remember the Referer each request was sent with, so we can replay it
// (many CDNs reject requests without the right Referer/Origin).
chrome.webRequest.onSendHeaders.addListener(
  (d) => {
    if (d.tabId < 0) return;
    const h = d.requestHeaders?.find((x) => x.name.toLowerCase() === 'referer');
    if (h) referers.set(d.requestId, h.value);
  },
  FILTER,
  ['requestHeaders', 'extraHeaders']
);

chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    const referer = referers.get(d.requestId);
    referers.delete(d.requestId);
    if (d.tabId < 0 || d.initiator?.startsWith('chrome-extension://')) return;
    if (d.statusCode < 200 || d.statusCode >= 300) return;
    if (d.method && d.method !== 'GET') return; // e.g. a player's HEAD check: not a separate stream

    let path;
    try {
      path = new URL(d.url).pathname;
    } catch {
      return;
    }
    const ct = d.responseHeaders?.find((x) => x.name.toLowerCase() === 'content-type')?.value || '';
    if (!/\.m3u8$/i.test(path) && !/mpegurl/i.test(ct)) return;

    const url = canonicalUrl(d.url);
    addItem(d.tabId, {
      key: 'hls:' + url,
      kind: 'hls',
      url,
      referer: referer || (d.initiator ? d.initiator + '/' : ''),
    });
  },
  FILTER,
  ['responseHeaders']
);

chrome.webRequest.onErrorOccurred.addListener((d) => referers.delete(d.requestId), FILTER);

// A new top-level navigation starts a fresh list for that tab.
chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (d.tabId >= 0) clearTab(d.tabId);
  },
  { urls: ['<all_urls>'], types: ['main_frame'] }
);

chrome.tabs.onRemoved.addListener((tabId) => clearTab(tabId));

// ---------------------------------------------------------------------------
// Popup messages
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.cmd === 'getItems') {
    focusTabId = msg.tabId;
    load().then(() => {
      const items = [...(tabs.get(msg.tabId)?.values() || [])];
      // Items restored after a service-worker restart may never have been probed.
      for (const it of items) if (!it.info && !isChild(msg.tabId, it.url)) enqueueProbe(msg.tabId, it.key);
      sendResponse(items);
    });
    return true;
  }
  if (msg?.cmd === 'clearTab') {
    clearTab(msg.tabId).then(() => sendResponse(true));
    return true;
  }
});
