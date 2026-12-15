# Troubleshooting

> **Status:** current (phase 6, T6.3, 2026-12-15). Facts from `PLAN.md` §7
> (risks) and §10 (known defects, to be merged here permanently) plus the
> operational pitfalls of `AGENTS.md` §13. The code is the source of truth.

## 1. Symptom → cause → what to do

| Symptom | Cause | What to do |
|---|---|---|
| `TypeError: TrustedHTML` on assignment | Trusted Types on youtube.com | only `createElement`/`textContent` (`AGENTS.md` §5.2) |
| List not visible | `overflow: hidden auto` on `ytd-menu-renderer` | portal in `body`, `position: fixed` |
| `adaptiveFormats` without `url` | SABR on the WEB client | InnerTube with `VISIONOS`/`IOS`/`ANDROID` |
| `LOGIN_REQUIRED` | anti-bot on a client | the chain moves to the next client, then a clear error |
| 403/410 on a media URL | expired `expire` signature | one re-resolve, then the error; ANDROID needs plain requests (no Range) — 403 on repeats |
| Transient 403 on a 1 MiB chunk | googlevideo anti-bot | the job retry usually passes; not a wiring failure |
| Action row wrapped | `flex-wrap` + no room | modes by measurement, 12 px slack incl. `margin-right: 8px` |
| Pill stuck at 42 % | service worker slept | state in `storage.session`, work in offscreen/background page |
| A/V drift after mux | different `timescale`/edit lists | mp4box faststart + `ffprobe` check, fallback 360p |
| `browser is not defined` | namespace | `shared/platform.js` (`globalThis.browser ?? globalThis.chrome`) |
| Firefox shows no background | only `service_worker` in the manifest | firefox override adds `background.scripts` |
| Controls invisible on the home page | mounted into a hidden `ytd-watch-metadata` template | anchors are valid only when visible (height > 0) |

## 2. Known defects

### UUID filenames on video downloads (fix deferred)

- **Symptom:** `downloads.download` sometimes receives a UUID instead of
  `{title} [{videoId}] {quality}.{ext}`. The file itself is intact (size and
  content correct) — only the name is lost. Frequency: 4 of 6 real video
  jobs; MP3 and small files unaffected; intermittent.
- **Mechanism:** `filename` is passed correctly in the download options
  (captured via CDP). The loss happens lower in Chromium (issues 40706258 /
  569240938): `filename` is dropped when *any* extension registers a
  `chrome.downloads.onDeterminingFilename` listener, even a silent one; the
  UUID is the blob-URL tail (fallback). Another extension and the PDF viewer
  are present on the test profile; the concrete listener is unconfirmed.
- **Proposed fix:** own `onDeterminingFilename` listener in
  `background/download.js` — a url→filename map, `suggest({filename,
  conflictAction: 'uniquify'})`, a guard for Firefox; patch release.
- **Status:** deferred by the user on 2026-12-12; the fix is a separate short
  session.

## 3. Risks and mitigations (`PLAN.md` §7)

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| 1 | YouTube tightens InnerTube (PoToken/anti-bot) | high | blocks everything | client chain, cache, quick fix, passive `videoplayback` interception as reserve (not enabled) |
| 2 | `n`-throttling on mobile clients | medium | slow | speed detection, client switch, re-resolve |
| 3 | `ytd-menu-renderer` markup changes (A/B) | medium | no controls | dynamic anchor + fallbacks, contract test (`tools/measure-dom.js`, matrix), silent exit + `ui.anchor_missing` |
| 4 | Service worker sleeps mid-job | high | lost progress | offscreen (Chrome) / background page (Firefox), state in `storage.session`, restore on remount |
| 5 | Memory on long 1080p mux | medium | tab crash | 1 MiB chunks, Blob parts, 600 МБ cap, fallback to a smaller quality |
| 6 | A/V drift after mux | low | bad file | faststart, `ffprobe` check, `timescale` handling, fallback |
| 7 | CORS/403 on googlevideo | medium | no download | `host_permissions` + fetch from the extension context, retries with backoff |
| 8 | Firefox host permissions not granted | medium | empty UI | `permissions.request` on click + explanation in popup and controls |
| 9 | LAME quality at 320k | low | «mud» | comparison with ffmpeg possible; encoder swappable |
| 10 | Portal clipped by foreign `overflow`/`transform` | low | invisible list | portal in `body`, `position: fixed`, checked by the matrix |

## 4. Operational notes

- **600 МБ file cap** — over-limit items are listed with a note and fail with
  a clear error (`TOO_BIG`); MP3 over 2 h fails with `TOO_LONG`. The limits
  are checked in the picker, not by the download.
- **Permissions** — the background fetches googlevideo, so a denied host
  permission means dead downloads; the controls and the popup detect it up
  front (`GET_PERMISSIONS`) and offer a request button instead of failing
  mid-download. Firefox needs the `permissions.request` flow; Chromium grants
  with the unpacked load.
- **Service worker sleep (Chrome)** — the job state lives in `storage.session`
  and the work in the offscreen document, so a sleeping SW loses nothing; the
  Firefox `background.scripts` page is kept alive by a 15 s alarm
  (`keep-alive.js`).
- **Anti-bot chains** — `VISIONOS → IOS → ANDROID`; ANDROID returns 403 on
  repeated Range requests, so it is a last resort and its muxed top-up uses
  one plain request without Range. See [`sites/youtube.md`](sites/youtube.md).
- **Diagnostics** — when something misbehaves in a dev build, the popup's
  diagnostics slot (probe, report, verbose flag) is the first stop; the report
  contains no URL queries, tokens or video titles. See
  [`logging.md`](logging.md).
- **Rollback** — during the refactor, a failing phase gate is reverted with
  `git revert`, never `reset --hard`; `refactor/multi-site` merges into
  `main` only green.