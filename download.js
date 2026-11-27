/* global $, el, parseM3U8, ivFor, guessExt, mapId, rangeHeader, parseContentRange, byteChunks, measureSize, summarize, nameFromUrl, safeName, withExt,
   fmtBytes, fmtDur, fmtSize, shortError, setRefererRule, removeRule, checkRemuxable, createMp4Writer */
// Two modes: an HLS stream (kind=hls, default) or a single MP4 file (kind=file).
const params = new URLSearchParams(location.search);
const kind = params.get('kind') === 'file' ? 'file' : 'hls';
const sourceUrl = params.get('url');
const referer = params.get('referer') || '';
const pageTitle = params.get('title') || '';

let master = null; // parsed master playlist, if any
let rootMedia = null; // parsed media playlist when the source isn't a master
let current = null; // { url, media, variant, first, remux: Promise<{ok, reason}|null> }
let prepareToken = 0;
let controller = null;
let ruleId = null;
let nameTouched = false;
let finished = false; // a download completed; Download stays disabled from then on
let savedDownloadId = null; // chrome.downloads id of the saved file, when Chrome's downloader saved it

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg, className = '') {
  $('#log').append(el('div', { className, textContent: `[${new Date().toLocaleTimeString()}] ${msg}` }));
  $('#log').scrollTop = $('#log').scrollHeight;
}

// Send the page's Referer/Origin on this tab's requests (many CDNs require it).
async function installHeaderRule() {
  if (!referer) return;
  try {
    const tab = await chrome.tabs.getCurrent();
    if (!tab) return;
    ruleId = 100000 + tab.id;
    await setRefererRule(ruleId, referer, { tabIds: [tab.id], initiatorDomains: [chrome.runtime.id], resourceTypes: ['xmlhttprequest'] });
  } catch (e) {
    log('Could not set Referer header: ' + shortError(e), 'warn');
  }
}

addEventListener('pagehide', () => ruleId != null && removeRule(ruleId));

// ---------------------------------------------------------------------------
// Networking
// ---------------------------------------------------------------------------
// Every attempt has its own time limit, so a server that never answers can't
// stall the page. Playlists get a short limit and few retries; segments more.
// `exact` (chunks of one file): the reply must be a 206 for exactly the requested
// bytes. Anything else means the server stopped honoring ranges, or — with `ifRange`
// — the file changed, so the download fails instead of splicing mismatched bytes.
async function fetchBytes(url, range, signal, { timeout = 30000, attempts = 5, exact = false, ifRange = null } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const headers = {};
      const rh = rangeHeader(range);
      if (rh) headers.Range = rh;
      if (rh && ifRange) headers['If-Range'] = ifRange;
      const limit = AbortSignal.timeout(timeout);
      const res = await fetch(url, { headers, credentials: 'include', signal: signal ? AbortSignal.any([signal, limit]) : limit });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (exact && (res.status !== 206 || parseContentRange(res.headers.get('content-range'))?.start !== range.offset)) {
        res.body?.cancel().catch(() => {});
        throw Object.assign(new Error('The server stopped sending the requested parts of the file (or the file changed). Try again with Parallel requests set to 1.'), { fatal: true });
      }
      let data = new Uint8Array(await res.arrayBuffer());
      if (exact && data.byteLength !== range.length) throw new Error(`Got ${data.byteLength} bytes, expected ${range.length}`);
      // Server ignored the Range header and sent the whole file.
      if (range && res.status === 200 && data.byteLength > range.length) {
        data = data.subarray(range.offset, range.offset + range.length);
      }
      return data;
    } catch (e) {
      if (signal?.aborted || e.fatal || attempt >= attempts) throw e;
      log(`Retry ${attempt} for ${url.split('?')[0].split('/').pop()}: ${shortError(e)}`, 'warn');
      await sleep(600 * attempt);
    }
  }
}

const loadPlaylist = async (url) =>
  parseM3U8(new TextDecoder().decode(await fetchBytes(url, null, undefined, { timeout: 8000, attempts: 2 })), url);

function keyLoader(signal) {
  const keys = new Map();
  return (url) => {
    if (!keys.has(url)) {
      keys.set(url, fetchBytes(url, null, signal).then((raw) => crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt'])));
    }
    return keys.get(url);
  };
}

async function segmentData(seg, getKey, signal) {
  const data = await fetchBytes(seg.url, seg.range, signal, seg.fetchOpts);
  if (seg.key?.method !== 'AES-128') return data;
  const key = await getKey(seg.key.url);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(seg.key, seg.seq) }, key, data));
}

// Fetch the first segment and see whether it can be remuxed to MP4.
async function remuxCheck(media) {
  if (guessExt(media) !== 'ts' || !media.segments.length) return { first: null, result: null };
  const first = await segmentData(media.segments[0], keyLoader(), undefined);
  return { first, result: checkRemuxable(first) };
}

// ---------------------------------------------------------------------------
// Output sinks
// ---------------------------------------------------------------------------
const MIME = { mp4: 'video/mp4', m4a: 'audio/mp4', ts: 'video/mp2t', aac: 'audio/aac', mp3: 'audio/mpeg', ac3: 'audio/ac3', ec3: 'audio/eac3', webm: 'video/webm' };

async function diskSink(filename, ext) {
  // Offering only this file type (no "All files") makes the dialog keep the extension.
  const handle = await showSaveFilePicker({
    // Chrome reopens the dialog in the folder last used with this id. If that folder is gone
    // (say, an unplugged external drive), it falls back to the default folder.
    id: 'save',
    suggestedName: filename,
    excludeAcceptAllOption: true,
    types: [{ description: ext.toUpperCase() + ' file', accept: { [MIME[ext] || 'application/octet-stream']: ['.' + ext] } }],
  });
  // If the extension was removed anyway, put it back before writing anything.
  const wanted = withExt(handle.name, ext);
  if (wanted !== handle.name) {
    try {
      await handle.move(wanted);
    } catch (e) {
      log(`Couldn't add .${ext} to "${handle.name}" (${shortError(e)}). Rename the file after it downloads.`, 'err');
    }
  }
  const w = await handle.createWritable();
  return {
    label: handle.name,
    write: (u8) => w.write(u8),
    // Overwrite bytes already written (used for the MP4 header patch).
    writeAt: (position, u8) => w.write({ type: 'write', position, data: u8 }),
    close: () => w.close(),
    abort: () => w.abort().catch(() => {}),
  };
}

function memorySink(filename) {
  const parts = [];
  const starts = [];
  let size = 0;
  const sink = {
    label: filename,
    write: (u8) => {
      starts.push(size);
      parts.push(u8);
      size += u8.length;
    },
    writeAt: (position, u8) => {
      const i = starts.indexOf(position);
      if (i < 0 || parts[i].length !== u8.length) throw new Error('writeAt must replace a whole earlier write');
      parts[i] = u8;
    },
    close: async () => {
      const url = URL.createObjectURL(new Blob(parts));
      sink.downloadId = await chrome.downloads.download({ url, filename, saveAs: false });
      savedDownloadId ??= sink.downloadId; // with separate audio, the video (first file) is the one to reveal
    },
    abort: () => (parts.length = 0),
  };
  return sink;
}

// ---------------------------------------------------------------------------
// Segment download
// ---------------------------------------------------------------------------
const MAX_CONC = 16;
const concurrency = () => Math.max(1, Math.min(MAX_CONC, Number($('#conc').value) || 3));

let activePool = null; // { resize(n) } of the segments or parts being fetched right now
let singleRequest = ''; // why the running download can't change its number of requests, if it can't

// The − and + buttons: change the number of parallel requests mid-download. The
// field keeps the number, so a later step (the separate audio) starts with it too.
function changeWorkers(delta) {
  const n = Math.max(1, Math.min(MAX_CONC, concurrency() + delta));
  $('#conc').value = String(n);
  activePool?.resize(n);
  updateWorkerButtons();
}

function updateWorkerButtons() {
  const n = concurrency();
  for (const [id, atLimit, tip] of [
    ['concDown', n <= 1, 'One request fewer'],
    ['concUp', n >= MAX_CONC, 'One more request'],
  ]) {
    $('#' + id).disabled = !!singleRequest || atLimit;
    $('#' + id).title = singleRequest || tip;
  }
  $('#concAdjust').title = singleRequest;
}

// This download is one streamed request, which can't be split up midway.
function lockWorkers(reason) {
  singleRequest = reason;
  updateWorkerButtons();
}

// Also used for one MP4 split into byte ranges. A pool of workers each fetch the
// next unclaimed piece; `aheadPerWorker` caps how many pieces per worker are
// fetched ahead of the writer, and `describe` words the progress line.
async function downloadMedia(media, writer, label, signal, first, { aheadPerWorker = 8, describe } = {}) {
  const segs = media.segments;
  const total = segs.length;
  let target; // workers wanted: read from the field when they start, then changed by − and +
  let workers = 0; // workers running
  const running = [];
  describe ??= (done, total) => `${label}: ${done}/${total} segments`;
  const getKey = keyLoader(signal);
  const maps = new Map();
  const results = new Array(total);
  let next = 0;
  let written = 0;
  let done = 0;
  let bytes = 0;
  let lastMap = '';
  let writeChain = Promise.resolve();
  let writeError = null;
  const t0 = performance.now();

  const progress = () => showProgress(done / total, describe(done, total, bytes), bytes, t0);

  async function flush() {
    while (written < total && results[written]) {
      const id = mapId(segs[written].map);
      if (id && id !== lastMap) {
        await writer.write(maps.get(id));
        lastMap = id;
      }
      await writer.write(results[written]);
      results[written] = null;
      written++;
    }
  }

  function store(i, data) {
    results[i] = data;
    done++;
    bytes += data.byteLength;
    progress();
    writeChain = writeChain.then(flush).catch((e) => {
      writeError = writeError || e; // e.g. disk full: stop the workers right away
    });
  }

  // Init segments (fMP4) are fetched up front.
  for (const s of segs) {
    const id = mapId(s.map);
    if (id && !maps.has(id)) maps.set(id, await fetchBytes(s.map.url, s.map.range, signal));
  }

  if (first && total) {
    next = 1;
    store(0, first);
  }

  // `workers` changes synchronously as a worker starts and stops, so when the pool
  // shrinks, exactly the surplus workers stop (each after its current piece).
  async function worker() {
    workers++;
    try {
      while (next < total) {
        if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
        if (writeError) throw writeError;
        if (workers > target) return;
        // Don't run too far ahead of the writer (keeps memory bounded).
        if (next - written > target * aheadPerWorker) {
          await sleep(50);
          continue;
        }
        const i = next++;
        store(i, await segmentData(segs[i], getKey, signal));
      }
    } finally {
      workers--;
    }
  }
  const spawn = () => {
    while (workers < Math.min(target, total - next)) running.push(worker());
  };

  progress();
  target = concurrency(); // after the init segments, so a click while they load counts
  activePool = {
    resize(n) {
      target = n;
      spawn();
    },
  };
  try {
    spawn();
    // Workers added mid-download join `running`, so wait until no batch is left.
    while (running.length) await Promise.all(running.splice(0));
  } finally {
    activePool = null;
  }
  await writeChain;
  if (writeError) throw writeError;
  if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
  await writer.close();
}

const CHUNK = 4 * 1024 * 1024;

// A single file. With Parallel requests > 1 and a server that supports byte ranges,
// it's fetched as 4 MB chunks in parallel (through the same ordered writer as HLS
// segments); otherwise it's streamed in one request.
async function downloadFile(url, writer, signal) {
  const conc = concurrency();
  if (conc === 1) {
    lockWorkers('This file is downloading in one request, which can\'t be split up midway. To change the number of requests during a download, start it with Parallel requests set to 2 or more.');
    return streamFile(await fetchFile(url, signal), writer);
  }

  // Probe with the first chunk: a 206 with the full size means ranges work.
  const res = await fetchFile(url, signal, { Range: rangeHeader({ offset: 0, length: CHUNK }) });
  const cr = parseContentRange(res.headers.get('content-range'));
  if (res.status !== 206 || !cr || cr.start !== 0 || !cr.total) {
    if (res.status === 206) {
      // Partial reply without a usable size: start over with a plain request.
      res.body?.cancel().catch(() => {});
      log('Server did not report the file size; downloading in one request.', 'warn');
      lockWorkers("The server didn't report the file size, so this file is downloading in one request, which can't be split up.");
      return streamFile(await fetchFile(url, signal), writer);
    }
    log("Server doesn't support partial downloads; downloading in one request.", 'warn');
    lockWorkers("The server doesn't support partial downloads, so this file can only download in one request.");
    return streamFile(res, writer); // a 200 is already the whole file
  }

  const size = cr.total;
  const first = new Uint8Array(await res.arrayBuffer());
  if (first.byteLength !== Math.min(CHUNK, size)) throw new Error(`Got ${first.byteLength} bytes, expected ${Math.min(CHUNK, size)}`);
  // If-Range needs a strong ETag or a Last-Modified date; weak ETags are ignored.
  const etag = res.headers.get('etag');
  const ifRange = etag && !etag.startsWith('W/') ? etag : res.headers.get('last-modified');
  const fetchOpts = { exact: true, ifRange };
  const segments = byteChunks(size, CHUNK).map((range) => ({ url, range, fetchOpts }));
  if (segments.length > 1) log(`Downloading in ${segments.length} parts, ${Math.min(concurrency(), segments.length - 1)} at a time.`);
  await downloadMedia({ segments }, writer, 'File', signal, first, {
    aheadPerWorker: 4, // at most about (requests × 5) × 4 MB held in memory
    describe: (done, total, bytes) => `File: ${Math.floor((bytes / size) * 100)}%`,
  });
}

async function fetchFile(url, signal, headers = {}) {
  const res = await fetch(url, { headers, credentials: 'include', signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

// Streams one response body into the sink.
async function streamFile(res, writer) {
  const total = Number(res.headers.get('content-length')) || Number(params.get('size')) || 0;
  const reader = res.body.getReader();
  const t0 = performance.now();
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    await writer.write(value);
    bytes += value.length;
    showProgress(total ? bytes / total : 0, total ? `File: ${Math.floor((bytes / total) * 100)}%` : 'File', bytes, t0);
  }
  await writer.close();
}

function showProgress(fraction, label, bytes, t0) {
  const secs = (performance.now() - t0) / 1000;
  $('#progress').value = fraction;
  $('#stats').textContent = `${label} · ${fmtBytes(bytes)} · ${fmtBytes(bytes / Math.max(secs, 0.001))}/s`;
}

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------
const span = (textContent, className = '') => el('span', { textContent, className });

function renderInfo(media, size) {
  const s = summarize(media);
  const v = current?.variant;
  // With a quality dropdown, the resolution is already in the selected option.
  const inDropdown = !!master;
  const facts = el(
    'div',
    { className: 'facts' },
    !inDropdown && v?.resolution && span(v.resolution.replace('x', '×'), 'pill'),
    span(s.live ? 'Live' : fmtDur(s.duration)),
    span(size === undefined ? 'measuring size…' : fmtSize(size) || 'size unknown'),
    span(`${s.segments} segments`),
    s.encrypted && span('AES-128 (decrypted while downloading)')
  );
  $('#info').replaceChildren(
    ...[
      facts,
      s.live && span('Live stream: only the segments currently listed will be downloaded.', 'warn'),
      s.drm && span(`Uses ${s.drm} encryption (DRM), which can't be downloaded.`, 'err'),
    ].filter(Boolean)
  );
}

function showLoadError(e) {
  const msg = "Couldn't load playlist: " + shortError(e);
  $('#info').textContent = msg;
  $('#fmtNote').textContent = '';
  log(msg, 'err');
}

function setFormat(state) {
  const box = $('#toMp4');
  const note = $('#fmtNote');
  $('#mp4Label').hidden = false;
  box.disabled = true;
  if (state.kind === 'checking') {
    note.textContent = 'Checking stream…';
  } else if (state.kind === 'native') {
    $('#mp4Label').hidden = true;
    note.textContent = `Saved as .${state.ext} (the stream is already in this format).`;
  } else if (state.kind === 'ok') {
    box.disabled = false;
    note.textContent = '';
  } else if (state.kind === 'no') {
    box.checked = false;
    note.textContent = `Can't convert to MP4 (${state.reason}). Saving as .ts.`;
  }
}

// Default file name: title from the manifest > page title > a readable URL path segment.
function pickName(media) {
  const name = [master?.title, media.title, pageTitle, nameFromUrl(sourceUrl), current?.url && nameFromUrl(current.url)]
    .filter(Boolean)
    .map(safeName)
    .find((n) => n !== 'video');
  if (nameTouched) return; // keep the user's name, and leave heading and title alone
  $('#name').value = name || 'video';
  showName();
}

// The heading and the tab title both show the default file name. Typing changes
// neither; runDownload puts an edited name in the tab title.
function showName() {
  $('#heading').textContent = $('#heading').title = document.title = $('#name').value;
}

// Only what the master playlist itself states about each quality.
function variantLabel(v) {
  const bw = v.avgBandwidth || v.bandwidth;
  return [v.resolution, v.frameRate ? Math.round(v.frameRate) + ' fps' : '', bw ? Math.round(bw / 1000) + ' kbps' : '']
    .filter(Boolean)
    .join(' · ');
}

function updateAudioOptions() {
  const sel = $('#audio');
  sel.replaceChildren();
  $('#audioRow').hidden = true;
  if (!master) return;
  const v = master.variants[Number($('#variant').value)];
  const tracks = master.media.filter((m) => m.type === 'AUDIO' && m.url && m.groupId === v.audio);
  if (!tracks.length) return;
  sel.append(new Option('— Skip audio —', ''));
  tracks.forEach((t, i) => sel.append(new Option(`${t.name}${t.language ? ' (' + t.language + ')' : ''}`, String(i), false, t.isDefault)));
  if (!tracks.some((t) => t.isDefault)) sel.value = '0';
  sel._tracks = tracks;
  $('#audioRow').hidden = false;
}

async function prepareSelected() {
  const token = ++prepareToken;
  const variant = master ? master.variants[Number($('#variant').value)] : null;
  const url = variant ? variant.url : sourceUrl;
  $('#start').disabled = true;
  $('#info').textContent = 'Loading playlist…';
  setFormat({ kind: 'checking' });
  updateAudioOptions();
  try {
    const media = master ? await loadPlaylist(url) : rootMedia;
    if (token !== prepareToken) return;
    if (media.type !== 'media') throw new Error('Expected a media playlist');

    current = { url, media, variant, first: null, remux: null };
    log(`Loaded ${variant?.resolution ? variant.resolution + ' ' : ''}playlist: ${media.segments.length} segments, ${fmtDur(media.duration)}.`);
    renderInfo(media, undefined);
    pickName(media);
    $('#start').disabled = !!summarize(media).drm || !media.segments.length;

    const bw = variant ? variant.avgBandwidth || variant.bandwidth : 0;
    measureSize(media, bw).then((size) => token === prepareToken && renderInfo(media, size));

    const ext = guessExt(media);
    if (ext !== 'ts') {
      setFormat({ kind: 'native', ext });
      current.remux = Promise.resolve(null);
    } else {
      current.remux = remuxCheck(media)
        .then(({ first, result }) => {
          if (token !== prepareToken) return result;
          current.first = first;
          setFormat(result.ok ? { kind: 'ok' } : { kind: 'no', reason: result.reason });
          return result;
        })
        .catch((e) => {
          if (token === prepareToken) setFormat({ kind: 'no', reason: e.message });
          return { ok: false, reason: e.message };
        });
    }
  } catch (e) {
    if (token === prepareToken) showLoadError(e);
  }
}

// Picks the output writer: TS → MP4 when possible and wanted, else as-is.
async function openOutput(media, remuxResult, baseName, audio, useDisk) {
  const native = guessExt(media);
  const remux = native === 'ts' && remuxResult?.ok && $('#toMp4').checked;
  let ext = remux ? 'mp4' : native;
  if (audio && ext === 'mp4') ext = 'm4a';
  const filename = withExt(baseName, ext);
  const sink = useDisk ? await diskSink(filename, ext) : memorySink(filename);
  return { writer: remux ? createMp4Writer(sink) : sink, filename: sink.label, remux };
}

// While downloading: lock the settings, show progress and the Cancel button.
// Once a download has finished, the settings and Download stay locked.
function setBusy(busy) {
  for (const id of ['variant', 'audio', 'name', 'toMp4', 'conc', 'toDisk', 'start']) {
    const el = $('#' + id);
    if (busy) {
      el.dataset.wasDisabled = el.disabled;
      el.disabled = true;
    } else if (!finished) {
      el.disabled = el.dataset.wasDisabled === 'true';
    }
  }
  if (!busy && !finished) $('#start').disabled = false;
  $('#cancel').hidden = !busy || finished;
  // The − and + buttons show only while downloading; the field shows the number in full colour.
  $('#concAdjust').hidden = !busy;
  $('#conc').classList[busy ? 'add' : 'remove']('live');
  if (busy) lockWorkers('');
  $('#cancel').disabled = false;
  $('#reveal').hidden = busy || !finished;
  if (busy) {
    $('#progressBox').classList.remove('idle');
    $('#progress').value = 0;
    $('#stats').textContent = 'Starting…';
  }
}

// Replaces the tab's icon with an emoji, drawn as an SVG so it needs no image file.
function setFavicon(emoji) {
  const link = document.querySelector('link[rel="icon"]') || document.head.appendChild(Object.assign(document.createElement('link'), { rel: 'icon' }));
  link.href = 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text y=".9em" font-size="90">${emoji}</text></svg>`);
}

// Moves this tab to the far left of its window (Chrome keeps it after any pinned tabs).
async function moveTabToFront() {
  try {
    const tab = await chrome.tabs.getCurrent();
    if (tab && tab.index !== 0) await chrome.tabs.move(tab.id, { index: 0 });
  } catch (e) {
    log('Could not move the tab: ' + shortError(e), 'warn');
  }
}

// Runs one download with the shared busy state, Cancel button and error reporting.
// The task sets ctx.out once it has opened an output, so a failure can discard it.
async function runDownload(task) {
  controller = new AbortController();
  const ctx = { signal: controller.signal, name: safeName($('#name').value), useDisk: $('#toDisk').checked && 'showSaveFilePicker' in window, out: null };
  document.title = ctx.name;
  setBusy(true);
  try {
    await task(ctx);
    finished = true;
    $('#stats').textContent += ' — complete';
    setFavicon('✅');
  } catch (e) {
    ctx.out?.writer.abort();
    if (e.name === 'AbortError') {
      log(ctx.out ? 'Download cancelled; the partial file was discarded.' : 'Cancelled.', 'warn');
      $('#stats').textContent = 'Cancelled';
    } else {
      log('Failed: ' + shortError(e), 'err');
      $('#stats').textContent = 'Failed';
    }
  } finally {
    controller = null;
    setBusy(false);
  }
}

async function downloadHls(ctx) {
  const { media, remux } = current;
  const remuxResult = await remux;
  const first = current.first; // read after the check finished, before anything can change it
  ctx.out = await openOutput(media, remuxResult, ctx.name, false, ctx.useDisk);
  moveTabToFront();
  log(`Downloading video → ${ctx.out.filename}${ctx.out.remux ? ' (converting to MP4)' : ''}`);
  await downloadMedia(media, ctx.out.writer, 'Video', ctx.signal, first);
  log('Video done.', 'ok');

  const sel = $('#audio');
  if (!$('#audioRow').hidden && sel.value !== '') {
    const track = sel._tracks[Number(sel.value)];
    const audio = await loadPlaylist(track.url);
    const { first: audioFirst, result } = await remuxCheck(audio);
    ctx.out = await openOutput(audio, result, `${ctx.name}-audio`, true, false);
    log(`Downloading audio (${track.name}) → ${ctx.out.filename}`);
    await downloadMedia(audio, ctx.out.writer, 'Audio', ctx.signal, audioFirst);
    log(`Audio done. Merge with: ffmpeg -i "<video file>" -i "${ctx.out.filename}" -c copy "${ctx.name}-merged.mp4"`, 'ok');
  }
}

async function downloadMp4File(ctx) {
  const filename = withExt(ctx.name, 'mp4');
  const sink = ctx.useDisk ? await diskSink(filename, 'mp4') : memorySink(filename);
  ctx.out = { writer: sink, filename: sink.label };
  moveTabToFront();
  log(`Downloading → ${sink.label}`);
  await downloadFile(sourceUrl, sink, ctx.signal);
  log('Done.', 'ok');
}

async function initHls() {
  try {
    const root = await loadPlaylist(sourceUrl);
    if (root.type === 'master') {
      master = root;
      const sel = $('#variant');
      root.variants.forEach((v, i) => sel.append(new Option(variantLabel(v) || `Variant ${i + 1}`, String(i))));
      sel.onchange = prepareSelected;
      $('#variant').hidden = false;
      $('#variantLabel').textContent = 'Quality';
      log(`Master playlist with ${root.variants.length} qualities.`);
    } else {
      rootMedia = root;
    }
    prepareSelected();
  } catch (e) {
    showLoadError(e);
  }
}

function initFile() {
  for (const row of document.querySelectorAll('.hls-only')) row.hidden = true;
  $('#variantLabel').textContent = 'File';
  const size = Number(params.get('size'));
  $('#info').replaceChildren(el('div', { className: 'facts' }, span('MP4'), span(size ? fmtBytes(size) : 'size unknown')));
  $('#name').value = safeName(pageTitle || nameFromUrl(sourceUrl) || 'video');
  showName();
  $('#start').disabled = false;
}

(async () => {
  if (!sourceUrl) {
    $('#info').textContent = 'No URL given.';
    return;
  }
  $('#src').textContent = sourceUrl;
  $('#name').value = safeName(pageTitle || 'video');
  showName();
  $('#name').addEventListener('input', () => (nameTouched = true));
  if (!('showSaveFilePicker' in window)) {
    $('#toDisk').checked = false;
    $('#toDisk').disabled = true;
  }
  $('#start').onclick = () => runDownload(kind === 'file' ? downloadMp4File : downloadHls);
  if (!/Mac/.test(navigator.platform)) $('#reveal').textContent = 'Open folder';
  // Chrome's downloader saved it: open its folder with the file selected. A file
  // streamed to disk went where the user chose in the save dialog, which no
  // extension API can open, so fall back to Chrome's default download folder.
  $('#reveal').onclick = () => {
    if (savedDownloadId != null) chrome.downloads.show(savedDownloadId);
    else chrome.downloads.showDefaultFolder();
  };
  $('#concDown').onclick = () => changeWorkers(-1);
  $('#concUp').onclick = () => changeWorkers(1);
  $('#cancel').onclick = () => {
    $('#cancel').disabled = true;
    $('#stats').textContent = 'Cancelling…';
    controller?.abort();
  };
  // Closing the tab mid-download loses the file, so ask first. Chrome shows its own
  // "Leave site?" prompt; setting returnValue as well covers older code paths.
  addEventListener('beforeunload', (e) => {
    if (!controller) return;
    e.preventDefault();
    e.returnValue = '';
  });

  await installHeaderRule();
  if (kind === 'file') initFile();
  else await initHls();
})();
