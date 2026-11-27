# AGENTS.md

Notes for anyone (human or agent) changing Stream Grabber. The README covers what the extension does for users. This file covers how to work on it.

## The codebase in one minute

A Manifest V3 Chrome extension with **no build step and no dependencies**. Every `.js` file at the root is a plain browser script, loaded as is.

| Context | Entry | Scripts it loads, in order |
|---|---|---|
| Service worker | `background.js` | `importScripts('util.js', 'hls.js')` |
| Popup | `popup.html` | `util.js`, `dom.js`, `popup.js` |
| Download page | `download.html` | `util.js`, `dom.js`, `hls.js`, `remux.js`, `download.js` |

- Shared code reaches the other scripts as globals. Each file lists the globals it uses in a `/* global … */` comment; keep that comment up to date.
- `util.js` and `remux.js` end with `if (typeof module !== 'undefined') module.exports = …` so Node can `require` them. The tests load everything else through a VM (see below).
- Flow: the service worker detects `.m3u8` and `<video>` MP4 traffic per tab. It checks each item once in the background ("probes" it) and keeps the items in `chrome.storage.session`, so they survive service-worker restarts. The popup lists them. **Download** opens `download.html?kind=hls|file&url=…&referer=…&title=…[&size=…]` in the source tab's window, and the page does all the fetching and saving.
- Many CDNs need the page's Referer/Origin, so the extension sets them through `declarativeNetRequest` session rules (`setRefererRule` in `util.js`). Rule ids: `1` is the service worker's probe rule (`2` in the Incognito instance), and `100000 + tabId` is a download page's rule. A new rule must not reuse these ids.
- Incognito runs in `split` mode. Fetches and downloads must stay inside the session that started them, so don't hand work across contexts (for example, from the download page to the service worker).

## Developing a feature

1. Put pure logic (parsing, naming, formatting, sizes) in `util.js` or `hls.js`, so it can be unit tested without stubs. Put wiring in the context's own file.
2. Messages shown to users are short and plain. Errors go through `shortError()` ("Timed out", "HTTP 403", "Network error"). The download page writes to its log with `log(msg, 'warn' | 'err' | 'ok')`.
3. Every network request needs a time limit (`AbortSignal.timeout`), so a server that never answers can't stall anything. The probe queue runs one probe at a time, because the probes share one header rule.
4. Add or update tests in the same change (see below), and update the README when users would notice the change. Its Tests section lists what each test file covers.
5. Run `npm test`. It must pass and stay fast (about 2 s today).
6. Commit straight to `main`; don't create feature branches. Commits use `type(scope): Sentence in the imperative`, for example `feat(download-page): …`, `fix(incognito): …`. Then add a one-line summary and a few `- ` bullets that say what changed, tests included.

## Versioning

The version lives only in `manifest.json` (`"version"`). `package.json` has none; don't add one. Follow semver, `MAJOR.MINOR.PATCH`:

| Bump | When | Example |
|---|---|---|
| `PATCH` | Bug fixes and small changes users won't see as new (`fix(…)`, `perf(…)`) | `1.3.0` → `1.3.1` |
| `MINOR` | New features or new visible behaviour that keep existing behaviour working (`feat(…)`) | `1.3.1` → `1.4.0`, resetting `PATCH` |
| `MAJOR` | Changes that break what users rely on: a removed feature, a new permission Chrome will prompt for, a changed file name or format | `1.4.0` → `2.0.0`, resetting the rest |

- Bump once per release, not once per commit. If several changes go out together, the largest one decides the bump.
- Changes that don't ship to users (`docs(…)`, `test(…)`, `chore(…)`) don't bump the version.
- Chrome only accepts one to four dot-separated integers, so don't use pre-release or build suffixes like `-beta.1` or `+abc`.
- Put the bump in the commit with the change that triggers it, or in a separate `chore(release): Bump version to X.Y.Z` commit.

## Tests

`npm test` runs `node --test tests/`, which picks up `tests/*.test.mjs`. Helpers live in `tests/fixtures/`, where the runner doesn't treat them as tests.

| File | What it covers | How |
|---|---|---|
| `unit.test.mjs` | `util.js` and `hls.js`: parsing, IVs, sizes, names, formatting, errors | Loads the scripts into one VM context |
| `remux.test.mjs` | TS → MP4 tables | `require('../remux.js')` and a synthetic stream |
| `background.test.mjs` | Detection, probe queue, Referers, badge, clearing, restart | VM, stub `chrome.*`, local HTTP server |
| `popup.test.mjs` | Cards and buttons | VM, fake DOM, stub `chrome.*` |
| `download.test.mjs` | Saved bytes for every download path, page state | VM, fake DOM, stub `chrome.*`, local HTTP server |
| `fixtures/vm.mjs` | `runScripts`, `source`, `plain`, `fakeElement`, `findAll`, `texts`, `waitFor` | Shared by every VM-based test |
| `fixtures/mpegts.mjs` | Builds synthetic H.264/AAC MPEG-TS and reads MP4 boxes | Shared by the remux and download page tests |

### Rules for adding tests

- **Test each behaviour once, at the lowest layer that has it.** Formatting, message wording and parsing belong in `unit.test.mjs`. Page tests check the wiring only: that the right helper is called and its result reaches the screen. Assert loosely there (`/encryption \(DRM\)/`, not the whole string). Before adding a test, search the suite for the behaviour: `grep -rn "<function or message>" tests/`. If it is already covered, extend that test.
- **Group by concern, not by input.** For example, all detection filters are in one test, and all the ways a tab gets cleared are in one test.
- **Use the shared helpers.** Don't copy `plain`, the fake DOM or polling loops into a test file. Add new helpers to `tests/fixtures/`.
- **Check the bytes, not just "it finished".** Download tests compare the saved file with what the server sent (`sameBytes`). That is how ordering, decryption and range bugs show up.
- **Prove a new test can fail.** Break the code it protects (delete the line, flip the condition), watch the test fail, then restore the code. Do this for any test that guards a regression.
- **When a new test fails, decide which side is wrong.** Most first failures in this session were mistakes in the test (wrong expected range, a cross-realm compare, a too-short wait), not bugs. If the code's behaviour is reasonable, fix the expectation and say what you pinned.

### Pitfalls of running the extension in Node's VM

- **Cross-realm objects:** objects and arrays created inside the VM fail `assert.deepEqual` against literals, even when they print the same ("Values have same structure but are not reference-equal"). Wrap them with `plain(x)`. `assert.equal` on primitives is fine.
- **Top-level `const`/`let` are not properties of the context.** Read them by evaluating an object literal in the context, as `unit.test.mjs` does.
- **Stub realm matters:** `background.test.mjs` creates its `chrome.*` stubs inside the VM, so their promises match background.js's realm. Cross-realm awaits take extra microtask turns and change timing.
- **Provide globals explicitly.** A context only has what you pass in. For example, the download page needs `crypto` (AES), `Option` (quality/audio lists), `DOMException`, `Blob`, `fetch` and `performance`. A missing global shows up as a `ReferenceError` or a test that hangs.
- **Fake elements start empty.** Seed the defaults that the HTML sets (`toMp4.checked`, `toDisk.checked`, `conc.value = '3'`, `start.disabled`), or tests run paths users never hit. `fakeElement` copies a selected `Option`'s value into the `<select>`, as the DOM does.
- **Hidden requests:** the page also fetches things you don't trigger yourself. `measureSize` sends a HEAD request for the *middle* segment, and `remuxCheck` fetches the first one. A server that fails on its first hit must sit on a path those requests don't touch. `openPage` resets the request log and the per-path hit counts.
- **Unawaited follow-ups:** some click handlers start work they don't await (the popup's Clear calls `refresh()`). Wait a tick before asserting on it.
- **Waiting:** use `waitFor(pred)`, never a fixed sleep. Retries in `fetchBytes` really sleep (600 ms × attempt), so keep tests that retry to a minimum.
- **Timers:** a page timer left running keeps `node --test` alive (the popup's 1.6 s toast). Pass the VM an `unref`'d `setTimeout`.
- **Time limits:** `background.test.mjs` replaces `PROBE_TIMEOUT_MS` in the source with 400 ms. Make other limits short the same way, rather than waiting the real time.
- **Downloads:** `chrome.downloads.download` gets a `blob:` URL. Read it in the stub with `resolveObjectURL` from `node:buffer`. For files, `showSaveFilePicker` is replaced by `fakePicker` in `download.test.mjs`, which records the options, the renames and every write.
- **Big buffers:** use `sameBytes` (or `Buffer.equals`) rather than `deepEqual` on multi-megabyte data, so a failure doesn't print megabytes of diff. Parallel MP4 tests need a file bigger than one 4 MB part.
- **String sorts:** sort `Range` headers by their numeric offset, not as strings.
