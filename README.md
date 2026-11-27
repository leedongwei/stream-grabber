# Stream Grabber (Chrome extension)

Finds video on the current page and downloads it:

- **HLS streams** (`.m3u8`) are downloaded segment by segment and saved as one file, by default an `.mp4`.
- **MP4 files** played by the page's `<video>` element are downloaded as-is, in parallel parts when the server allows it.

## Install

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** and pick this folder
4. Pin the extension. The badge shows how many streams it found on the tab.

## Usage

Play the video, then open the popup. Streams the page loaded before the extension was running (for example, a tab left open while the extension was reloaded) are recovered from the page's own list of loaded files when the popup opens.

### HLS streams

Each stream appears with its title, best resolution, length, estimated size and number of qualities. The quality and audio-track playlists that the player loads behind the scenes are hidden, so each video shows up once.

- **Download** opens the download page:
  - **Quality**: every option shows what the playlist states (resolution, frame rate, bitrate). The line underneath shows length, estimated size and segment count for the selected quality.
  - **File name**: filled in automatically. It uses the title in the manifest if there is one (`#EXT-X-SESSION-DATA` `com.apple.hls.title`, or `#EXTINF` titles), otherwise the page title, otherwise a readable part of the URL.
  - **Convert to MP4** (on by default): repackages the MPEG-TS segments into a standard MP4 as they download, with no re-encoding and no quality loss. It works for H.264 video with AAC audio, which covers almost all HLS. For other codecs (HEVC, AC-3, MP3…) it saves `.ts` and explains why.
  - **Stream straight to disk**: writes the file as it downloads instead of holding it in memory. Use it for long videos.
  - AES-128 encrypted streams are decrypted automatically.
- **Copy ffmpeg** copies an `ffmpeg … -c copy out.mp4` command, if you'd rather use ffmpeg.

### MP4 files

Files the page plays in a `<video>` element appear with their exact size (from the response headers). **Download** opens the download page, named after the page title. It fetches the file with the page's Referer, so servers that refuse downloads from other sites (hotlink protection) still work.

If the server supports byte ranges, the file is fetched as 4 MB parts over several connections at once (**Parallel requests**, 3 by default; set it to 1 for a single request). While a download runs, the **−** and **+** buttons next to Parallel requests change the number of connections, for example when each one turns out slower than expected. A file started with 1 request (or from a server without byte ranges) is one stream and can't be split midway, so the buttons are disabled for it. Each part must come back as exactly the bytes asked for, and `If-Range` makes the download fail rather than mix two versions if the file changes on the server midway. Keep the tab open until the download finishes.

### Incognito

To use the extension in Incognito windows, turn on **Allow in Incognito** on its `chrome://extensions` details page. It runs in split mode: Incognito windows get their own copy of the extension, so streams are fetched with the Incognito session's cookies, the download page opens in an Incognito window, and downloads (direct MP4s and saved HLS files) belong to the Incognito session, so Chrome doesn't keep them in your regular download history.

MP4 segments that players fetch with JavaScript (HLS/DASH through Media Source Extensions) are not listed: they're pieces of a stream, not files.

## How it works

| File | Role |
|---|---|
| `background.js` | Service worker. Detects `.m3u8` and `<video>` MP4 traffic and remembers each request's Referer. Reads each playlist once (5 s limit) to get length, size, quality and title. |
| `hls.js` | M3U8 parsing, AES-128 IVs, size estimation |
| `remux.js` | TS → MP4 converter with no dependencies: reads the TS packets, splits video into H.264 frames and audio into AAC frames, then writes a regular MP4 (`moov` at the end) |
| `util.js` | Shared by every context: file-name guessing, URL helpers, formatting, short error messages, the Referer header rule |
| `dom.js` | `$` and `el()` helpers for the popup and download page |
| `download.*` | Download page. HLS: parallel segment fetching with retries and time limits, AES-128 decryption, MP4 conversion. File mode: fetches one MP4 with the page's Referer, in parallel byte ranges when the server supports them. Both write to disk or memory. |
| `popup.*` | List of detected streams |

Requests go out with the page's original Referer/Origin (set with `declarativeNetRequest` session rules), since many CDNs require it.

## Tests

```bash
npm test
```

Runs Node's built-in test runner (Node 20+, no dependencies, no network):

- `tests/unit.test.mjs`: playlist parsing (keys, maps, byte ranges, titles), AES IVs, size estimates, names, formatting, URL and error helpers
- `tests/remux.test.mjs`: checks the MP4 tables the converter writes for a synthetic MPEG-TS stream (including frames split across packets and B-frames with negative composition offsets)
- `tests/background.test.mjs`: runs the service worker with stand-in Chrome APIs against a local HTTP server, covering detection filters, Referers and the probe header rule, the probe queue (focused tab first, time limits), error messages, MP4 detection, the badge, clearing, and state restored after a service-worker restart
- `tests/popup.test.mjs`: runs the popup with a stand-in DOM and Chrome APIs, checking what each card shows (facts, errors, DRM, hidden quality playlists) and what Download, Copy ffmpeg and Clear do
- `tests/download.test.mjs`: runs the download page against a local HTTP server, checking the saved bytes for MP4 files (one request, parallel byte ranges with `If-Range`, servers without ranges, files that change midway) and HLS streams (AES-128, fMP4 init segments, byte ranges, retries, TS → MP4, quality and audio choice), plus changing the number of parallel requests mid-download, saving to disk, naming, cancelling, failures and the page state after a download
- `tests/fixtures/mpegts.mjs`: builds the synthetic MPEG-TS streams and reads MP4 boxes, for the remux and download page tests
- `tests/fixtures/vm.mjs`: loads the extension scripts into a VM and provides the stand-in DOM and polling helpers the other tests share

See `AGENTS.md` for how the tests are built and the rules for adding new ones.

## Limitations

- DRM-protected streams (Widevine, FairPlay, SAMPLE-AES) can't be downloaded. The extension makes no attempt to bypass DRM or site protections.
- For live streams, it downloads only the segments in the playlist at that moment.
- Streams with separate audio playlists download as two files. Merge them with `ffmpeg -i video.mp4 -i audio.m4a -c copy out.mp4`.
- Only download content you have the right to download.
