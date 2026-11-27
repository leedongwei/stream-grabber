// HLS helpers (service worker and download page): M3U8 parsing, segment
// decryption parameters and size estimation. Needs util.js (isMeaningfulName).
/* global isMeaningfulName */

function parseAttrs(str) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(str))) out[m[1]] = m[2].startsWith('"') ? m[2].slice(1, -1) : m[2];
  return out;
}

function parseByteRange(s, defaultOffset) {
  const [len, off] = String(s).split('@');
  return { length: Number(len), offset: off !== undefined ? Number(off) : defaultOffset };
}

function parseM3U8(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines[0] || !lines[0].startsWith('#EXTM3U')) throw new Error('Not an M3U8 playlist');
  const abs = (u) => new URL(u, baseUrl).href;

  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    const variants = [];
    const media = [];
    let title = null;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith('#EXT-X-STREAM-INF:')) {
        const a = parseAttrs(l.slice(18));
        let j = i + 1;
        while (j < lines.length && lines[j].startsWith('#')) j++;
        if (j < lines.length) {
          variants.push({
            bandwidth: Number(a.BANDWIDTH) || 0,
            avgBandwidth: Number(a['AVERAGE-BANDWIDTH']) || 0,
            resolution: a.RESOLUTION || '',
            frameRate: Number(a['FRAME-RATE']) || 0,
            audio: a.AUDIO || null,
            url: abs(lines[j]),
          });
          i = j;
        }
      } else if (l.startsWith('#EXT-X-MEDIA:')) {
        const a = parseAttrs(l.slice(13));
        media.push({
          type: a.TYPE,
          groupId: a['GROUP-ID'],
          name: a.NAME || a.LANGUAGE || '',
          language: a.LANGUAGE || '',
          isDefault: a.DEFAULT === 'YES',
          url: a.URI ? abs(a.URI) : null,
        });
      } else if (l.startsWith('#EXT-X-SESSION-DATA:')) {
        // Apple's standard place for a title: DATA-ID="com.apple.hls.title"
        const a = parseAttrs(l.slice(20));
        if (!title && /title/i.test(a['DATA-ID'] || '') && a.VALUE) title = a.VALUE;
      }
    }
    variants.sort((a, b) => b.bandwidth - a.bandwidth);
    return { type: 'master', variants, media, title };
  }

  const segments = [];
  let seq = 0;
  let key = null;
  let map = null;
  let range = null;
  let lastEnd = 0;
  let segDur = 0;
  let duration = 0;
  let endList = false;
  let title = null;
  let bitrate = 0; // #EXT-X-BITRATE (kbps), applies until changed

  for (const l of lines) {
    if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = parseInt(l.slice(22), 10) || 0;
    else if (l.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(l.slice(11));
      key = a.METHOD === 'NONE' ? null : { method: a.METHOD, url: a.URI ? abs(a.URI) : null, iv: a.IV || null, keyFormat: a.KEYFORMAT || 'identity' };
    } else if (l.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(l.slice(11));
      map = { url: abs(a.URI), range: a.BYTERANGE ? parseByteRange(a.BYTERANGE, 0) : null };
    } else if (l.startsWith('#EXT-X-BYTERANGE:')) range = parseByteRange(l.slice(17), lastEnd);
    else if (l.startsWith('#EXT-X-BITRATE:')) bitrate = Number(l.slice(15)) || 0;
    else if (l.startsWith('#EXTINF:')) {
      const rest = l.slice(8);
      segDur = parseFloat(rest) || 0;
      const comma = rest.indexOf(',');
      const t = comma >= 0 ? rest.slice(comma + 1).trim() : '';
      if (!title && isMeaningfulName(t)) title = t;
    } else if (l === '#EXT-X-ENDLIST') endList = true;
    else if (!l.startsWith('#')) {
      segments.push({ url: abs(l), seq, key, map, range, duration: segDur, bitrate });
      duration += segDur;
      lastEnd = range ? range.offset + range.length : 0;
      range = null;
      segDur = 0;
      seq++;
    }
  }
  return { type: 'media', segments, duration, endList, title };
}

const mapId = (m) => (m ? `${m.url}|${m.range ? m.range.offset + '-' + m.range.length : ''}` : '');

function rangeHeader(r) {
  return r ? `bytes=${r.offset}-${r.offset + r.length - 1}` : null;
}

// "bytes 0-99/1234" → { start: 0, end: 99, total: 1234 }; total is null for "/*". null if unparsable.
function parseContentRange(h) {
  const m = /^\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(h || '');
  return m ? { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? null : Number(m[3]) } : null;
}

// Splits a file of `total` bytes into consecutive ranges of at most `size` bytes.
function byteChunks(total, size) {
  const out = [];
  for (let offset = 0; offset < total; offset += size) out.push({ offset, length: Math.min(size, total - offset) });
  return out;
}

function ivFor(key, seq) {
  const iv = new Uint8Array(16);
  if (key.iv) {
    const hex = key.iv.replace(/^0x/i, '').padStart(32, '0');
    for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.substr(i * 2, 2), 16);
  } else {
    // Default IV: media sequence number as a 128-bit big-endian integer.
    const dv = new DataView(iv.buffer);
    dv.setUint32(8, Math.floor(seq / 2 ** 32));
    dv.setUint32(12, seq >>> 0);
  }
  return iv;
}

// Container of the segments as served: 'ts', 'mp4', 'm4a', 'aac', ...
function guessExt(media) {
  const first = media.segments[0];
  if (!first) return 'ts';
  if (first.map) return 'mp4';
  let e = '';
  try {
    e = (new URL(first.url).pathname.toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';
  } catch {}
  if (['m4s', 'mp4', 'm4v', 'cmfv', 'fmp4'].includes(e)) return 'mp4';
  if (['m4a', 'cmfa'].includes(e)) return 'm4a';
  if (['aac', 'mp3', 'ac3', 'ec3', 'webm'].includes(e)) return e;
  return 'ts';
}

function unsupportedEncryption(media) {
  const k = media.segments.find((s) => s.key && s.key.method !== 'AES-128');
  if (k) return k.key.method + (k.key.keyFormat !== 'identity' ? ` (${k.key.keyFormat})` : '');
  return null;
}

function summarize(media) {
  return {
    duration: media.duration,
    segments: media.segments.length,
    live: !media.endList,
    encrypted: media.segments.some((s) => s.key && s.key.method === 'AES-128'),
    drm: unsupportedEncryption(media),
  };
}

// --- Size -----------------------------------------------------------------

// Exact when the playlist lists byte ranges; otherwise null.
function exactSize(media) {
  const segs = media.segments;
  if (!segs.length || !segs.every((s) => s.range)) return null;
  const maps = new Map();
  for (const s of segs) if (s.map?.range) maps.set(mapId(s.map), s.map.range.length);
  const bytes = segs.reduce((n, s) => n + s.range.length, 0) + [...maps.values()].reduce((a, b) => a + b, 0);
  return { bytes, exact: true };
}

// From per-segment #EXT-X-BITRATE tags, when the playlist has them.
function bitrateTagSize(media) {
  const segs = media.segments;
  if (!segs.length || !segs.some((s) => s.bitrate)) return null;
  const bytes = segs.reduce((n, s) => n + ((s.bitrate || 0) * 1000 * s.duration) / 8, 0);
  return bytes ? { bytes, exact: false } : null;
}

const bandwidthSize = (media, bw) => (bw && media.duration ? { bytes: (bw * media.duration) / 8, exact: false } : null);

// Size of a remote file from a HEAD request, or a 1-byte range request's Content-Range. 0 if unknown.
async function remoteByteSize(url, signal) {
  try {
    const r = await fetch(url, { method: 'HEAD', credentials: 'include', signal });
    const cl = Number(r.headers.get('content-length'));
    if (r.ok && cl) return cl;
  } catch {}
  try {
    const r = await fetch(url, { headers: { Range: 'bytes=0-0' }, credentials: 'include', signal });
    const m = (r.headers.get('content-range') || '').match(/\/(\d+)\s*$/);
    r.body?.cancel().catch(() => {});
    if (m) return Number(m[1]);
  } catch {}
  return 0;
}

// Best available size: exact byte ranges > one measured segment scaled to the
// full duration > the master's advertised bandwidth > #EXT-X-BITRATE tags.
// Never throws: if measuring runs out of time it falls back to the guesses.
async function measureSize(media, bandwidth, signal) {
  const exact = exactSize(media);
  if (exact) return exact;
  const segs = media.segments;
  if (segs.length) {
    const seg = segs[Math.floor(segs.length / 2)];
    const b = await remoteByteSize(seg.url, signal);
    if (b) {
      const bytes = seg.duration && media.duration ? (b / seg.duration) * media.duration : b * segs.length;
      return { bytes, exact: false };
    }
  }
  return bandwidthSize(media, bandwidth) || bitrateTagSize(media);
}
