# Stream Grabber (Chrome extension)

Finds HLS (`.m3u8`) video streams on the current page and downloads them as a single file, by default an `.mp4`.

## Install

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** and pick this folder
4. Pin the extension. The badge shows how many streams it found on the tab.

## Usage

Play the video, then open the popup. Each stream appears with its title, best resolution, length, estimated size and number of qualities. The quality and audio-track playlists that the player loads behind the scenes are hidden, so each video shows up once.

- **Download** opens the download page:
  - **Quality**: every option shows resolution, bitrate and an estimated size. The estimates are corrected using the measured size of the selected quality.
  - **File name**: filled in automatically. It uses the title in the manifest if there is one (`#EXT-X-SESSION-DATA` `com.apple.hls.title`, or `#EXTINF` titles), otherwise the page title, otherwise a readable part of the URL.
  - **Convert to MP4** (on by default): repackages the MPEG-TS segments into a standard MP4 as they download, with no re-encoding and no quality loss. It works for H.264 video with AAC audio, which covers almost all HLS. For other codecs (HEVC, AC-3, MP3…) it saves `.ts` and explains why.
  - **Stream straight to disk**: writes the file as it downloads instead of holding it in memory. Use it for long videos.
  - AES-128 encrypted streams are decrypted automatically.
- **Copy ffmpeg** copies an `ffmpeg … -c copy out.mp4` command, if you'd rather use ffmpeg.

## How it works

| File | Role |
|---|---|
| `background.js` | Service worker. Detects `.m3u8` traffic and remembers each request's Referer. It also reads each playlist once (5 s limit) to get length, size, quality and title. |
| `hls.js` | M3U8 parsing, AES-128 IVs, size estimation |
| `remux.js` | TS → MP4 converter with no dependencies: reads the TS packets, splits video into H.264 frames and audio into AAC frames, then writes a regular MP4 (`moov` at the end) |
| `util.js` | Shared by every context: file-name guessing, URL helpers, formatting, short error messages, the Referer header rule |
| `dom.js` | `$` and `el()` helpers for the popup and download page |
| `download.*` | Download page: parallel segment fetching with retries and time limits, AES-128 decryption, writing to disk |
| `popup.*` | List of detected streams |

Requests go out with the page's original Referer/Origin (set with `declarativeNetRequest` session rules), since many CDNs require it.

## Tests

```bash
npm test
```

Runs Node's built-in test runner (Node 20+, no dependencies, no network):

- `tests/unit.test.mjs`: playlist parsing, size estimates, names, URL and error helpers
- `tests/remux.test.mjs`: builds a synthetic MPEG-TS stream (including frames split across packets and B-frames with negative composition offsets) and checks the MP4 tables the converter writes
- `tests/background.test.mjs`: runs the service worker with stand-in Chrome APIs against a local HTTP server, covering detection filters, the check queue, time limits and error messages

## Limitations

- DRM-protected streams (Widevine, FairPlay, SAMPLE-AES) can't be downloaded. The extension makes no attempt to bypass DRM or site protections.
- For live streams, it downloads only the segments in the playlist at that moment.
- Streams with separate audio playlists download as two files. Merge them with `ffmpeg -i video.mp4 -i audio.m4a -c copy out.mp4`.
- Only download content you have the right to download.
