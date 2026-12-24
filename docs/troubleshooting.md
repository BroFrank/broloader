# Troubleshooting

> **Status:** current (phase 14, T14.1–T14.4, 2026-12-23). Facts from the
> original plan — its risk table and known defects (both sections removed) —
> plus the operational pitfalls of `AGENTS.md` §13 and the browser quirks found
> by the T14.1 spike and the T14.2/T14.3 live runs. The code is the source of
> truth.

## 1. Symptom → cause → what to do

| Symptom | Cause | What to do |
|---|---|---|
| `TypeError: TrustedHTML` on assignment | Trusted Types on youtube.com | only `createElement`/`textContent` (`AGENTS.md` §5.2) |
| List not visible | `overflow: hidden auto` on `ytd-menu-renderer` | portal in `body`, `position: fixed` |
| `adaptiveFormats` without `url` | SABR on the WEB client | InnerTube with `VISIONOS`/`IOS`/`ANDROID` |
| `LOGIN_REQUIRED` | anti-bot on a client | the chain moves to the next client, then a clear error |
| 403/410 on a media URL | expired `expire` signature | one re-resolve, then the error; ANDROID needs plain requests (no Range) — 403 on repeats |
| Transient 403 on a 1 MiB chunk | googlevideo anti-bot | the job retry usually passes; not a wiring failure |
| `TypeError: Failed to fetch`, no status, in *all* contexts at once | googlevideo connection reset — a network-level flap (`net::ERR_CONNECTION_RESET`), not a context/CORS problem | the same battery fails from main/content/offscreen together and returns `206` when healthy; per-chunk 15 s timeout and 8-attempt capped backoff (T14.6); [`decisions.md`](decisions.md) ADR-19 |
| 403 mid-stream on one range, a re-resolve does not help | googlevideo anti-bot on the range | one re-resolve, then a clear error; ADR-19 |
| Plain GET without Range → `403` (every Firefox context), Range GET → `206` | googlevideo refuses no-Range on these URLs | the ANDROID muxed top-up ("no Range") is unverified against a real muxed URL — VISIONOS/JAW returned `muxed: []`; re-check when one appears |
| Action row wrapped | `flex-wrap` + no room | modes by measurement, 12 px slack incl. `margin-right: 8px` |
| Pill stuck at 42 % | service worker slept or the tab pipeline stopped reporting | state in `storage.session`, work in the content script (ADR-19, T14.3); staged host in offscreen/background; 25 s watchdog logs `job.stalled` |
| Pill stays «В очереди», the queue never drains | a zombie job holds the only slot — its pipeline died with the previous page | the watch retires it as `INTERRUPTED` after 60 s of silence (`job.zombie`) and drains the queue; cancelling a zombie frees the slot |
| Orphans in the OPFS staging directory | removing the staged file failed (cancel, SW sleep, disk error) | `pruneStaleStaging` at background start; `staging.drop_failed` in the journal |
| `staging.cancel_remove_failed` on every cancel | `removeEntry` race: the staged handle has an in-flight modification (§2) | orphans are pruned at background start; serialize the removal per job |
| «задача уже выполняется», terminal `job.error` UNKNOWN after a fallback | the offscreen `tasks` map still held the previous task during legacy `job.fallback` | obsolete: automatic quality fallback removed in T14.6; media now runs in the page pipeline |
| Firefox download: `Access denied for URL blob:https://www.youtube.com/…` | the downloads API cannot read a page-origin blob | save through the extension-origin OPFS blob (ADR-19), not a page blob |
| Firefox OPFS `QuotaExceededError` at ~1,67 GB | the quota is disk-derived: the test profile sat on tmpfs (1,56 GiB); on a real disk it is 10 GiB | real disk for FF profiles (`BROLOADER_TMP`); `persist()` hangs in Firefox and changes nothing |
| Firefox RSS grows to ~1–1.5× the file while staging 2.5 GiB | `STAGED_WRITE` structured-clone IPC buffers wait for GC; without the 32 MiB flush the OPFS writable itself kept the stream (~10 GiB) | `staging.js` flushes every 32 MiB; Firefox sends binary 1 MiB chunks (Chrome base64); RSS drops back to baseline after GC — not a leak |
| Reload/SPA/close during a job leaves the control `busy` or the queue stuck | the page-side pipeline dies with the page | `pagehide`/`yt-navigate-start` abort pipelines and cancel staged handles (T14.4/T14.5, `cancelled`); tab guards (`onRemoved`/`onUpdated`) end the job as `INTERRUPTED` (queued jobs of that tab dropped, `saving` survives), release the slot and pump the queue; the 60 s `job.zombie` watchdog is the fallback if the background missed the event |
| Brave `estimate()` says 2 GiB but 2,5 GiB writes fine | Chromium's quota estimate under-reports | measure the write, trust neither number; surface `QuotaExceededError` as a job error |
| Downloaded file without an extension / a UUID name | OPFS stores no MIME, Chromium drops `filename` | `staging.finish({ mimeType })` wraps the file (§2) |
| A/V drift after mux | different `timescale`/edit lists | mp4box faststart + `ffprobe` check; failure surfaces an error instead of a silent quality downgrade |
| `browser is not defined` | namespace | `shared/platform.js` (`globalThis.browser ?? globalThis.chrome`) |
| Firefox shows no background | only `service_worker` in the manifest | firefox override adds `background.scripts` |
| Controls invisible on the home page | mounted into a hidden `ytd-watch-metadata` template | anchors are valid only when visible (height > 0) |
| MP3/video job fails at once with NO_RECEIVER «tabs API недоступен» (Chrome; fixed T14.2, legacy bridge) | the offscreen document supports only `runtime` — there is no `tabs` there, so `sendToTab` has no transport | since T14.3 the main pipeline runs in the content script and fetches directly; the compatibility `MEDIA_RELAY` bridge still relays offscreen tab requests through the background (`canSendToTab` in `media-source.js`) |
| First chunk dies encoding with `Permission denied to access property "constructor"` (Firefox; fixed T14.2) | the chunk buffer is an Xray-wrapped foreign-realm `ArrayBuffer`: `length` and index access are allowed, but species methods (`subarray`, spread into `String.fromCharCode`) read `.constructor` and are denied | index-based `bufferToBase64` (`shared/base64.js`) and `toBuffer` (`shared/fetch-file.js`); no `subarray`/`slice`/spread on fetch bodies |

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

### Offscreen `tasks`-map collision on fallback (found by spike T14.1; obsolete after T14.3)

- **Symptom:** after a `job.fallback` (the reproduction walked 720p→480p→360p),
  the job dies with `job.error` UNKNOWN «задача уже выполняется» (~187 MiB in,
  after 187,517,849 B were already staged).
- **Mechanism:** `src/offscreen/offscreen.js` `startTask` threw when
  `tasks.has(jobId)`; the fallback task started while the previous task's entry
  was still in the map (its promise had not settled), so the *fallback* was
  rejected — a terminal job error, not a failed fallback.
- **Status:** with T14.3 offscreen no longer runs media tasks; the page
  pipeline (`content/pipeline.js`) deletes its job entry in `finally` before
  sending `PIPELINE_FAILED`, so a retry/fallback cannot collide with the
  finished run. `job.fallback`/`pickLowerVideoOption` were removed in T14.6:
  a stream failure never downgrades quality silently.

### `staging.cancel_remove_failed` on every cancel/fallback (found by spike T14.1, 2026-12-19)

- **Symptom:** `staging: remove: Failed to execute 'removeEntry' on
  'FileSystemDirectoryHandle': An attempt was made to modify an object where
  modifications are not allowed.` on each task teardown.
- **Mechanism:** the removal races an in-flight operation on the staged handle.
  Orphans are covered by `pruneStaleStaging` at background start, so nothing
  leaks — but the journal fills with `cancel_remove_failed` and the cleanup is
  not really per-outcome.
- **Status:** orphans are covered by `pruneStaleStaging` at background start;
  serializing the removal per job remains open.

## 3. Risks and mitigations

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| 1 | YouTube tightens InnerTube (PoToken/anti-bot) | high | blocks everything | client chain, cache, quick fix, passive `videoplayback` interception as reserve (not enabled) |
| 2 | `n`-throttling on mobile clients | medium | slow | speed detection, client switch, re-resolve |
| 3 | `ytd-menu-renderer` markup changes (A/B) | medium | no controls | dynamic anchor + fallbacks, contract test (`tools/measure-dom.js`, matrix), silent exit + `ui.anchor_missing` |
| 4 | Service worker sleeps mid-job | high | lost progress | page pipeline (content script) plus staged host (Chrome offscreen / Firefox background page), state in `storage.session`, restore on remount |
| 5 | Memory on long 1080p mux | medium | tab crash | 1 MiB chunks written straight to the staged file (ADR-18), 2 GiB video / 1 GiB audio cap, clear error instead of silent quality downgrade |
| 6 | A/V drift after mux | low | bad file | faststart, `ffprobe` check, `timescale` handling, no automatic quality downgrade |
| 7 | CORS/403 on googlevideo | medium | no download | fetch from the page origin (content script, ADR-19), `host_permissions` as safety net, retries with backoff |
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
  start (`pruneStaleStaging`), `staging.drop_failed` in the journal. The OPFS
  quota is disk-derived, not a browser constant: a Firefox profile on tmpfs
  shows ~1,56 GiB (the T9.2 number, an artifact), on a real disk 10 GiB — and
  2,6 GiB were written there cleanly; Brave's `estimate()` (2 GiB)
  under-reports as well (2,5 GiB wrote fine). `persist()` hangs in Firefox —
  moot on disk. Test FF profiles on a real disk (`BROLOADER_TMP`); the
  phase-15 caps (2,5 GiB video / 1,5 GiB audio) fit.
- **Permissions** — the tab fetches googlevideo from the page origin (ADR-19,
  T14.2), and `host_permissions` stays in the manifest as a safety net, so a
  denied host permission still matters for the fallback paths; the controls
  and the popup detect it up
  front (`GET_PERMISSIONS`) and offer a request button instead of failing
  mid-download. Firefox needs the `permissions.request` flow; Chromium grants
  with the unpacked load.
- **Service worker sleep (Chrome)** — the job state lives in `storage.session`,
  the media pipeline runs in the content script, and the staged host lives in
  the offscreen document, so a sleeping SW loses nothing; the Firefox
  `background.scripts` page is kept alive by a 15 s alarm (`keep-alive.js`).
- **Anti-bot chains** — `VISIONOS → IOS → ANDROID`; ANDROID returns 403 on
  repeated Range requests, so it is a last resort and its muxed top-up uses
  one plain request without Range. Caveat from the T14.1 spike: a plain GET
  without Range on the itag-140 audio URL → `403` in every Firefox context
  (Range GET → `206`), and no real muxed URL was available to test against
  (VISIONOS/JAW returned `muxed: []` in both browsers). See
  [`sites/youtube.md`](sites/youtube.md) and ADR-19.
- **Diagnostics** — when something misbehaves in a dev build, the popup's
  diagnostics slot (probe, report, verbose flag) is the first stop; the report
  contains no URL queries, tokens or video titles. See
  [`logging.md`](logging.md).
- **Rollback** — during the refactor, a failing phase gate is reverted with
  `git revert`, never `reset --hard`; `refactor/multi-site` merges into
  `main` only green.