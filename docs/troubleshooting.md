# Troubleshooting

> **Status:** current (phase 13, T13.1, 2026-12-18). Facts from the original
> plan — its risk table and known defects (both sections removed) — plus the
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
| Pill stays «В очереди», the queue never drains | a zombie job holds the only slot — its pipeline died with the previous page | the watch retires it as `INTERRUPTED` after 60 s of silence (`job.zombie`) and drains the queue; cancelling a zombie frees the slot |
| Orphans in the OPFS staging directory | removing the staged file failed (cancel, SW sleep, disk error) | `pruneStaleStaging` at background start; `staging.drop_failed` in the journal |
| Downloaded file without an extension / a UUID name | OPFS stores no MIME, Chromium drops `filename` | `staging.finish({ mimeType })` wraps the file (§2) |
| A/V drift after mux | different `timescale`/edit lists | mp4box faststart + `ffprobe` check, fallback 360p |
| `browser is not defined` | namespace | `shared/platform.js` (`globalThis.browser ?? globalThis.chrome`) |
| Firefox shows no background | only `service_worker` in the manifest | firefox override adds `background.scripts` |
| Controls invisible on the home page | mounted into a hidden `ytd-watch-metadata` template | anchors are valid only when visible (height > 0) |

## 2. Known defects

### UUID filenames on downloads (partially fixed 2026-12-16, titles deferred)

- **Symptom:** `downloads.download` sometimes receives a UUID instead of
  `{title} [{videoId}] {quality}.{ext}`. The file itself is intact (size and
  content correct) — only the name is lost. Frequency: 4 of 6 real video
  jobs; intermittent.
- **Mechanism, part one (titles):** `filename` is passed correctly in the
  download options (captured via CDP). The loss happens lower in Chromium
  (issues 40706258 / 569240938): `filename` is dropped when *any* extension
  registers a `chrome.downloads.onDeterminingFilename` listener, even a
  silent one; the UUID is the blob-URL tail (fallback). Another extension
  and the PDF viewer are present on the test profile; the concrete listener
  is unconfirmed.
- **Mechanism, part two (extensions):** when the fallback name is used,
  Chromium derives the extension from the blob's MIME type. OPFS does not
  store MIME — `getFile()` returns `application/octet-stream` (checked in
  Brave, 16.12) — and `octet-stream` maps to no extension, so the fallback
  name lost it (bare UUID). This affected video downloads from T9.3 and MP3
  from T9.5 — it surfaced as "no file found" in `tools/chromium-final.mjs`,
  which matches downloads by extension.
- **Fixed 2026-12-16:** `staging.finish({ mimeType })` wraps the OPFS file
  in a `File` with `audio/mpeg` (MP3) or `video/mp4` (mux, muxed itag 18)
  without copying bytes, so fallback names get the right extension
  (`<uuid>.mp3` / `<uuid>.mp4`).
- **Proposed fix for titles:** own `onDeterminingFilename` listener in
  `background/download.js` — a url→filename map, `suggest({filename,
  conflictAction: 'uniquify'})`, a guard for Firefox; patch release.
- **Status:** the title part deferred by the user on 2026-12-12; the fix
  is a separate short session.

## 3. Risks and mitigations

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| 1 | YouTube tightens InnerTube (PoToken/anti-bot) | high | blocks everything | client chain, cache, quick fix, passive `videoplayback` interception as reserve (not enabled) |
| 2 | `n`-throttling on mobile clients | medium | slow | speed detection, client switch, re-resolve |
| 3 | `ytd-menu-renderer` markup changes (A/B) | medium | no controls | dynamic anchor + fallbacks, contract test (`tools/measure-dom.js`, matrix), silent exit + `ui.anchor_missing` |
| 4 | Service worker sleeps mid-job | high | lost progress | offscreen (Chrome) / background page (Firefox), state in `storage.session`, restore on remount |
| 5 | Memory on long 1080p mux | medium | tab crash | 1 MiB chunks written straight to the staged file (ADR-18), 2 GiB video / 1 GiB audio cap, fallback to a smaller quality |
| 6 | A/V drift after mux | low | bad file | faststart, `ffprobe` check, `timescale` handling, fallback |
| 7 | CORS/403 on googlevideo | medium | no download | `host_permissions` + fetch from the extension context, retries with backoff |
| 8 | Firefox host permissions not granted | medium | empty UI | `permissions.request` on click + explanation in popup and controls |
| 9 | LAME quality at 320k | low | «mud» | comparison with ffmpeg possible; encoder swappable |
| 10 | Portal clipped by foreign `overflow`/`transform` | low | invisible list | portal in `body`, `position: fixed`, checked by the matrix |

## 4. Operational notes

- **2 GiB video / 1 GiB audio cap** — over-limit items are listed with a note
  naming their limit and fail with a clear error (`TOO_BIG`, per kind); MP3
  over 2 h fails with `TOO_LONG`. The limits are checked in the picker, not by
  the download.
- **Staging on disk (OPFS)** — the result is written to a staged file chunk by
  chunk (`src/background/staging.js`, ADR-18), so neither the muxer nor the MP3
  encoder ever holds the whole file in memory. `finish({ mimeType })` wraps it
  so the saved file keeps its extension; leftovers are pruned at background
  start (`pruneStaleStaging`), `staging.drop_failed` in the journal.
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