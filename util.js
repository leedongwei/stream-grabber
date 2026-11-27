// Shared helpers for every extension context (service worker, popup, download
// page): names, URLs, formatting, errors and the Referer header rule.

// --- Names ----------------------------------------------------------------

const GENERIC_NAME =
  /^(master|main|index|playlist|manifest|chunklist|prog_index|media|hls|dash|video|videos|vod|live|stream|streams|output|out|default|source|audio|mono|stereo|v\d+|\d+p?|\d+k|\d+x\d+|hd|sd|fhd|uhd|high|low|mid|medium|[0-9a-f-]{8,}|no desc|segment.*|seg.*|chunk.*|init)$/i;

function isMeaningfulName(s) {
  if (!s || s.length < 3 || !/[a-z]/i.test(s)) return false;
  if (GENERIC_NAME.test(s)) return false;
  // Long tokens with digits and no separators look like IDs or hashes.
  if (s.length >= 12 && /\d/.test(s) && !/[\s_-]/.test(s)) return false;
  return true;
}

// Walk the URL path from the end and return the first segment that reads like a name.
function nameFromUrl(url) {
  let parts;
  try {
    parts = new URL(url).pathname.split('/').filter(Boolean);
  } catch {
    return null;
  }
  for (let i = parts.length - 1; i >= 0; i--) {
    let p;
    try {
      p = decodeURIComponent(parts[i]);
    } catch {
      p = parts[i];
    }
    p = p.replace(/\.(m3u8|mp4|m4v|ts|m4s|mpd)$/i, '').replace(/[_.+]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (isMeaningfulName(p)) return p;
  }
  return null;
}

const safeName = (n) =>
  (n || 'video').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 150) || 'video';

// `name` with `.ext` on the end, unless it already ends that way (any case).
const withExt = (name, ext) => (name.toLowerCase().endsWith('.' + ext.toLowerCase()) ? name : `${name}.${ext}`);

// --- URLs -----------------------------------------------------------------

// URL without query string or fragment, for matching the same resource.
function stripQuery(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}

// "https://videosite.com/stream/abc/123/index-v1-a1.m3u8?token=…" → "https://videosite.com/…/index-v1-a1.m3u8"
function shortUrl(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    const file = parts.pop() || '';
    return u.origin + '/' + (parts.length ? '…/' : '') + file;
  } catch {
    return url;
  }
}

// --- Formatting -----------------------------------------------------------

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return (n / 1024 ** i).toFixed(i ? 1 : 0) + ' ' + u[i];
}

function fmtDur(s) {
  s = Math.round(s || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0');
}

// size: { bytes, exact } or null
const fmtSize = (size) => (size ? (size.exact ? '' : '≈ ') + fmtBytes(size.bytes) : null);

// Short, human reason for a failure: "Timed out", "HTTP 403", "Not a playlist", ...
function shortError(e) {
  if (e?.name === 'TimeoutError') return 'Timed out';
  const msg = String(e?.message || e);
  const http = msg.match(/HTTP \d+/);
  if (http) return http[0];
  if (/Not an M3U8/i.test(msg)) return 'Not a playlist';
  if (e?.name === 'TypeError') return 'Network error'; // fetch() network failures
  return msg.length > 60 ? msg.slice(0, 57) + '…' : msg;
}

// --- Referer / Origin header rule -------------------------------------------

// Many CDNs reject requests without the page's Referer/Origin. Our own fetches
// (and downloads) get them back through a declarativeNetRequest session rule.
// Rule ids: 1 = background probes (2 in incognito), 100000 + tab id = download pages.
async function setRefererRule(id, referer, condition) {
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [id],
    addRules: [
      {
        id,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [
            { header: 'referer', operation: 'set', value: referer },
            { header: 'origin', operation: 'set', value: new URL(referer).origin },
          ],
        },
        condition,
      },
    ],
  });
}

// The download page for an HLS stream (kind 'hls') or a single file (kind 'file').
const downloadPageUrl = (params) => chrome.runtime.getURL('download.html') + '?' + new URLSearchParams(params);

const removeRule = (id) => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }).catch(() => {});

if (typeof module !== 'undefined') {
  module.exports = { isMeaningfulName, nameFromUrl, safeName, withExt, stripQuery, shortUrl, fmtBytes, fmtDur, fmtSize, shortError };
}
