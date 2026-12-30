# Testing

> **Status:** current (phase 17, T17.2, 2026-12-30). Code: `test/`, `tools/`,
> `build.mjs`. The checklists are `AGENTS.md` §11–§12 (Russian); the code and
> the runs are the source of truth.

Four layers: pure unit tests, the preview stand, real-browser checks and the
release gate. Everything is runnable from `npm` scripts; screenshots and other
test artifacts never go into git.

## 1. Unit tests — `npm test`

`node --test` over `test/*.js` (33 files, 280 tests). No DOM, no browser:
pure logic and module boundaries. Coverage highlights:

| Area | Tests |
|---|---|
| formats, picker, sizes, filenames, bytes | `formats`, `picker`, `mp3`, `filename`, `bytes`, `progress`, `mode` |
| site registry and boundary | `sites` (no direct `sites/youtube/*` imports from the core, adapter contracts, match patterns vs manifest), `site-youtube`, `url`, `preferences` |
| network layer | `innertube`, `fetch-file` (retries, timeout/abort, `noRange`, quality-neutral failures), `media-source` (compat bridge: remote tab path, local fallback, cancel), `media-relay`, `media-streams` (content registry), `base64`, `keep-alive`, `messaging`, `permissions` (+`-noapi`) |
| jobs | `jobs` (states, retries, quality preservation, 2.5/1.5 GiB limits), `jobs-queue` (FIFO policy, one running slot, tail limit — media flows through the fake tab's handlers as in production) |
| media | `mux` (mp4box fixtures), `mp3`, `staging` (OPFS write/read/cleanup on every outcome), `pipeline` (page-side runners over `STAGED_*`, cancel cleanup, event-loop yield) |
| logging and locales | `log`, `log-noop` (alias parity), `locales` (ru/en parity, release filter) |
| i18n and wallets | `i18n`, `wallets` (canonical addresses, QR SVG validity) |
| release plumbing | `package`, `release` |

## 2. Preview stand — `npm run preview`

`tools/preview.js` (port 8923) rebuilds `dist/`, serves a mock
`ytd-watch-metadata` layout with a `chrome.*` stub and simulated job progress.
Routes: `/watch` (the controls on the mock layout — pill height follows the
mock action buttons, `?likeheight=<px>` to override) and `/popup` (the real
popup; `navigator.clipboard` stub writes to `__previewCopied`). Used for
visual checks without installing the extension; the stand matches
`*://*.youtube.com/*` plus `localhost` in the registry, like `url.js` allows.

`npm run test:popup` (`tools/popup-preview-check.mjs`) is a permanent DOM
test on top of the stand in headless Chromium (CDP; the stand is started by
the tool when needed): fallback download, donate screen (open/copy/QR/back/
Esc), widths 320/360/400 × light/dark, no settings in the markup, zero page
exceptions. Headless quirk: button activation by Enter is the sequence
keyDown → char → keyUp with an activated target.

## 3. Real-browser checks

- **`tools/firefox-check.mjs`** — runs `dist/firefox` in Firefox (stable or
  ESR) through geckodriver with a throwaway profile and the temporary-addon
  mechanism (same as `web-ext run`). Opens the reference video, collects the
  content-script marker, the controls block, the mode, alignment deltas
  (height/top/bottom/center against the action buttons) and the list items
  (the numbers come from the background, so this also covers the whole
  content → background → InnerTube chain), takes screenshots. `--job audio|
  video` runs a job to completion, verifies the file with `ffprobe` and its
  size against the option label, then reads the log ring from the extension
  page (`bg.boot` count, `bg.suspend`, keep-alive). Its helpers are exported
  for the matrix tool.
- **`tools/firefox-matrix.mjs`** — the 19-case test matrix in Firefox, one
  browser session, cases rerunnable via `--only`. Keyboard is synthetic
  (geckodriver rejects W3C actions on buttons; events are dispatched to the
  trigger, whose capture listener finds the combobox — the same path as Esc).
  Long video `op5iFWp0H1k` covers `tooBig`/`tooLong` and a full small-job run.
- **`tools/chromium-final.mjs`** — the §11 scenarios on Brave/Chromium
  (`--load-extension=dist/chrome`, `--headless=new`, CDP): DOM contract by
  width, cold load + SPA navigations, portal, cancel/retry, MP4 1080p/720p and
  MP3 192/320 with `ffprobe`, themes and scale, live/age-gated, reload during MP3
  encoding, diagnostics (probe, report, ring), `ui.anchor_missing` sentinel.
  Partial runs (`--only`) report a global `ok: false` when a case they don't
  include (e.g. `report_ring`) is missing — that is expected, not a failure.
- **`tools/staging-check.mjs`** — the staging lifecycle in the real browsers
  (`--browser all|chromium|firefox`): a big video (staging grows during the
  fetch and empties after `done`), a cancel mid-download, a page reload mid-
  download, a media error and a synthetic 2.5 GiB `scale` stream through the
  real `STAGED_*` → OPFS → `downloads.download` path (memory/blob URL/cleanup)
  — on every outcome the staged file is gone and nothing is left in the
  downloads list. The OPFS directory is read from a context of the same
  extension origin (a popup tab in Chromium, `popup.html` in Firefox).
  `node tools/staging-check.mjs`.
- **`tools/opfs-spike.mjs`** — the T9.2 spike behind ADR-18: OPFS in the real
  contexts (offscreen + service worker on Chromium, extension page +
  background page on Firefox), a 120 MiB write in 1 MiB chunks with timing and
  heap deltas, read-back, `createSyncAccessHandle` availability and streaming
  through a `blob:` URL. Run once to decide, kept as evidence.
- **`tools/measure-dom.js`** — prints a snippet to paste into the DevTools
  console of a live watch page (no automation dependency): anchor, `free`,
  `total`, `wrapped`, `portalInBody`, `likeHeight`/`pillHeight`/`heightDelta`,
  `likeTop`/`pillTop`/`topDelta`, `likeBottom`/`pillBottom`/`bottomDelta`,
  `likeCenter`/`pillCenter`/`centerDelta` with the expectation that all four
  deltas are ≤ 1 px, and the widths to check: 896 / 1024 / 1280 / 1440 / 1920
  / 2560.

Known transient: googlevideo.com occasionally answers a 1 MiB chunk with
HTTP 403 (anti-bot); the job retry usually passes on the second run. It is a
network artefact, not a wiring failure.

## 4. Release gate — `npm run verify:release`

`tools/verify-release.mjs` (exported as `verify({ mode })`, CLI under a guard,
so tests and the release workflow can import it). 10 checks per
browser, exit 0/1/2, `--json` / `--report <file>`:

1. manifest version = `package.json`, `manifest_version` 3, locales present;
2. no journal strings (`log:head`, `log:errors`, `log:chunk:`, `LOG_APPEND`,
   `broloader-log`, `popupDiagnostics`, `verbose`, …) — text files only,
   case-insensitive;
3. no `innerHTML`, `eval(`, `new Function`, `outerHTML`,
   `insertAdjacentHTML`;
4. no `import()`/`importScripts` with an http(s) URL (remote code);
5. directory size < 2 MiB per browser;
6. manifest backgrounds and icons: chrome — `service_worker`, firefox —
   `scripts` (not both); icons 16/32/48/128 checked per map; every manifest
   path exists.

`--mode dev` runs the same structural set but **requires** the log strings to
be present — proof that the release aliases cut something instead of the
journal never having been built.

## 5. Manual scenarios (`AGENTS.md` §11.3)

The checklist every product change should walk through: cold load and SPA
transitions; portal open/close (Esc, outside click); pick → download →
progress → cancel → retry, including a transient/timed-out chunk that retries
without losing progress or quality; the queue (a second pick waits its slot,
starts after the first terminal, cancel of a waiting job leaves the running one
alone); MP4 1080p/720p and MP3 192/320 verified with `ffprobe` (±3 % of the
labelled size, selected quality/bitrate unchanged); limits 2.5/1.5 GiB at the
boundary and +1 byte; pill alignment height/top/bottom/center within ±1 px;
light/dark themes at 100 %/125 % scale on 896–2560 px widths; no-audio, live
and private videos; reload/SPA during MP3 encoding; staging cleaned on every
outcome (`tools/staging-check.mjs`, including the 2.5 GiB scale run); Firefox
host permissions; diagnostics (`ui.anchor_missing`, popup probe, report
without URLs with queries, tokens or titles).

## 6. Artifacts

Screenshots and reports are artifacts, not content: `popup-preview-check`
writes to `dist/screenshots/` (covered by `.gitignore` via `dist/`); the
browser tools (`firefox-check`, `firefox-matrix`, `chromium-final`) write
screenshots to `dist/screenshots/` and JSON reports to
`/tmp/opencode/`. Nothing under `dist/`, the screenshot
directories or `*.log` is committed.

## 7. Green state

A commit is made only from a green state (`AGENTS.md` §14.1): `npm run build`,
`npm test`, and where applicable `npm run lint:firefox` (manifest/background
changed), `npm run build:release` + `npm run verify:release` (journal,
diagnostics or build changed), `npm run test:popup` (popup changed), and
`grep -rn "innerHTML\|eval(" dist` empty.