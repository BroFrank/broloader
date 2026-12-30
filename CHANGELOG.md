# CHANGELOG

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versions follow
[Semantic Versioning](https://semver.org/). Entries are written in English.

Only `## [Unreleased]` lives in this file. The `/release` and `/release_patch`
commands move its entries to `docs/releases/vX.Y.Z.md` and clear the file.
Releases are archived in [docs/releases/](docs/releases/README.md); the condensed
history of 0.1.0–0.8.1 is in [docs/releases/0.x.md](docs/releases/0.x.md).

## [Unreleased]

### Changed

- Limit labels in the controls and popup reflect the new caps (T15.2):
  over-limit video items show «больше 2,5 ГБ» / «over 2.5 GB» and audio items
  show «больше 1,5 ГБ» / «over 1.5 GB», while `TOO_BIG` errors read «файл
  больше 2,5 ГБ» / «файл больше 1,5 ГБ» (English: "file exceeds the 2.5 GB
  limit" / "file exceeds the 1.5 GB limit"). Over-limit items stay visible,
  marked and flagged `tooBig`; popup selects keep them disabled with the note.
- Size limits are raised (T15.1): video downloads up to 2.5 GiB and MP3 audio up
  to 1.5 GiB (previously 2 GiB / 1 GiB). The 2-hour MP3 duration cap stays, the
  `TOO_BIG` messages use the new bounds and the chunk budget keeps headroom for
  2.5 GiB streams.
- MP4 muxing, single-stream fetch and MP3 encoding now execute in the page's
  content script (ADR-19, T14.3) instead of the offscreen/background context:
  `PIPELINE_RUN`/`PIPELINE_CANCEL` drive `runFetch`/`runMux`/`runMp3` in the
  page origin with direct media fetches, yielding the event loop after every
  chunk and batch; progress/results return as `PIPELINE_PROGRESS`/`DONE`/
  `FAILED`. The memory bounds of batches (1 MiB / 256 samples) and staging
  are preserved.
- Staged output crosses the `STAGED_OPEN`/`WRITE`/`FINISH`/`COPY`/`CANCEL`/
  `RELEASE` bridge (`background/stage-host.js`). The Chrome offscreen document
  is reduced to a staged save host (OPFS + `blob:` URL, `OFFSCREEN_REVOKE`),
  Firefox runs the same host in its background page, and the faststart
  payload copy happens in the host. The old offscreen media messages are
  removed; the `MEDIA_*` transport remains as a compatibility layer.
- Media transport runs in the page context (ADR-19, T14.2): the tab's content
  script pulls `googlevideo` chunks (1 MiB, `credentials: 'omit'`, URL
  unmodified) over the `MEDIA_OPEN`/`MEDIA_CHUNK`/`MEDIA_ABORT` bridge, while
  the offscreen/background pipeline only consumes them; the transport itself
  moved to `src/shared/fetch-file.js`. Per-chunk retries and per-kind
  `403/410` handling stay content-side; the bridge falls back to a local
  fetch when no tab is involved.

### Fixed

- Chrome staged writes reach the offscreen save host directly (`STAGED_*` from
  a content script skip the service worker), so a service-worker sleep during
  a download no longer breaks the message channel and fails the job with
  `NO_RECEIVER`.
- A `FORBIDDEN` (403/410) pipeline failure after a service-worker restart
  still gets the single forced player re-resolve and continues the same
  selected option, with the retry flag persisted in the job snapshot so the
  budget stays one.
- Control pills are vertically aligned with the YouTube action buttons (T16.1):
  `#broloader-actions` now uses `align-self: flex-start` instead of stretching
  to the 48 px flex line (which had shifted the pills 4 px below the like
  buttons), and the DOM contract checks height, top, bottom and center with a
  ±1 px tolerance.
- Chunk resilience without quality loss (T14.6): transient failures and hangs
  on a 1 MiB media chunk now retry with a 15 s per-attempt timeout and up to 8
  attempts with capped exponential backoff, repeating only the current chunk
  while preserving accepted chunks, progress and already downloaded streams.
  Automatic video quality fallback (`job.fallback`/`pickLowerVideoOption`) is
  removed: exhausted retries surface a clear `NETWORK`/`TIMEOUT` error with
  details (`offset`, `end`, `attempt`, `phase`, `status`), `FORBIDDEN`
  (403/410) triggers one force re-resolve of the same selected option, and a
  vanished format yields `NO_FORMATS`/`UNPLAYABLE` — the selected video height
  and MP3 bitrate/source are never silently changed.
- Finished output of the page-side pipeline is saved to disk through the staged
  bridge (T14.4): `staging.js` flushes the OPFS writable every 32 MiB so the
  Firefox save host does not accumulate the file in memory, Firefox sends
  1 MiB chunks as binary typed arrays (Chrome keeps base64 over JSON messages),
  `pagehide` aborts active pipelines and cancels their open staged handles, and
  terminal pipeline failures remove staged files and revoke `blob:` URLs before
  the queue pumps. Reloading a page during a job now ends it cleanly instead of
  leaving a `busy` control.
- Job lifecycle and queue are decoupled from offscreen media (T14.5): states
  follow `downloading → processing` during mux/MP3, and a reload, SPA
  transition or tab close aborts the page pipeline (`pagehide`/
  `yt-navigate-start` send `PIPELINE_FAILED(CANCELLED)` + `STAGED_CANCEL`).
  Background tab guards (`tabs.onRemoved`/`tabs.onUpdated`) end missed live
  jobs for that tab as `INTERRUPTED` (dropping its queued jobs while leaving
  `saving` downloads alone), release the slot and pump the queue; other tabs
  are untouched and the 60 s `job.zombie` watchdog remains the fallback.
  Offscreen stays only as the Chrome save bridge and the Firefox keep-alive
  alarm is retained for the background orchestrator.
- Offscreen tab requests are relayed through the background (`MEDIA_RELAY`):
  the Chrome offscreen document supports only `runtime`, so `sendToTab` there
  had no transport and every media job died with NO_RECEIVER.
- Chunk buffers are encoded with index-based base64: Firefox wraps fetch
  bodies in a foreign-realm (Xray) view whose species methods (`subarray`,
  spread) are denied with «Permission denied to access property "constructor"».
