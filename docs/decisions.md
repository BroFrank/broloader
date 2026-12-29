# Decisions (ADRs)

> **Status:** current (phase 16, T17.1, 2026-12-29). ADR-1…ADR-9 are carried
> over from the original plan (its architecture section, removed; updated where
> later work superseded details);
> ADR-10…ADR-17 record the decisions made in the multi-site refactor, in the
> order they appear below; ADR-18 records the phase-9 decision on disk
> staging; ADR-19 records the phase-14 decision on the page-side media
> pipeline and the save bridge, with the T14.4–T14.6, T15.1 and T16.1
> follow-ups. Each entry links to the code that implements it.

Format: context → decision → consequences. "Supersedes" notes what changed a
later decision. The hard invariants these decisions produce live in
`../AGENTS.md` §5.

## Platform and build

### ADR-1. Manifest V3, one code base, two generated manifests

MV2 is dead in Chromium (disabled 138–139 in 2025, flags removed in 151) and
Firefox supports MV3 without `background.service_worker` (bug 1573659). So:
one code base, `manifests/base.json` plus `chrome.json`/`firefox.json`
overrides, version injected from `package.json`. The Firefox manifest adds
`background.scripts`, `browser_specific_settings.gecko` (`id`,
`strict_min_version: "121.0"`, `data_collection_permissions`).

Code: [`manifests/`](../manifests), [`build.mjs`](../build.mjs).

### ADR-2. esbuild bundling to IIFE

Firefox `background.scripts` does not understand ESM, so every bundle is
built as IIFE. Also gives one file per context and lets the release build
alias modules out (ADR-14).

Code: [`build.mjs`](../build.mjs).

### ADR-3. Vanilla ES2022 + JSDoc, no framework

No runtime weight, no CSP problems, no build-time framework machinery for a
personal extension under a 2 MiB package budget.

Code: [`src/`](../src).

### ADR-10 (phase 6). Icons generated from a single source

`assets/logo/b5.png` (512×512 RGBA) is the single source; `sharp` (a dev
dependency only — never in the bundle) resizes it into `icons/16|32|48|128.png`
via `npm run icons`. The old analytical arrow/gradient renderer in
`tools/make-icons.mjs` was deleted. The source itself changed from `b2.png`
to `b5.png` in phase 12 (T12.1) — new logo, same single-source contract.

Code: [`tools/make-icons.mjs`](../tools/make-icons.mjs),
[`assets/logo/README.md`](../assets/logo/README.md).

## Media

### ADR-4. InnerTube client chain instead of page parsing

`ytInitialPlayerResponse` on the page returns `adaptiveFormats` without URLs
(SABR) — parsing the page is pointless. Direct links come from InnerTube; the
chain is `VISIONOS → IOS → ANDROID`, the first success is cached 10 min in
`storage.session`. `VISIONOS` needs `visitorData` (from `ytcfg`, no cookies);
`ANDROID` answers 403 on repeated requests, so it is the last resort. The
InnerTube chain and the media fetches run in the page context (content script,
ADR-19); `host_permissions` stay in the manifest as a safety net. Note: the
original plan's wording was "`ANDROID`→`IOS`"; the chain and its order were
revised during implementation and live-verification.

Code: [`src/sites/youtube/innertube.js`](../src/sites/youtube/innertube.js),
[`src/sites/youtube/background/api.js`](../src/sites/youtube/background/api.js).

### ADR-5. MP4 muxing with mp4box.js, no re-encoding

H.264 + AAC streams concatenate into a valid MP4 without transcoding —
1080p at a sane package size. mp4box.js (~1 MB local vendor) writes a
faststart `moov`; Range chunks of 1 MiB keep memory under control and go
straight to the staged file (ADR-18); 2.5 GiB video file limit (raised in
T15.1). Muxed itag 18 (360p) is a normal list option, not a silent fallback:
failure never downgrades quality (T14.6).
Since T14.3 the mux runs in the **content script page context** (ADR-19): the
batches go through the `STAGED_*` bridge to the extension-context staged file;
the event loop yields after each chunk and batch.
ffmpeg.wasm was rejected (+31 MiB, CSP, memory).

Code: [`src/background/mux.js`](../src/background/mux.js),
[`src/sites/youtube/content/pipeline.js`](../src/sites/youtube/content/pipeline.js),
[`src/background/stage-host.js`](../src/background/stage-host.js),
[`src/vendor/`](../src/vendor).

### ADR-6. MP3 via lamejs in the content script, not ffmpeg.wasm

YouTube has no MP3 (AAC itag 140, Opus 251), so MP3 is transcoded on the
client: `decodeAudioData` (the browser decodes AAC/Opus) → lamejs → the staged
file (ADR-18), resampled to 44.1 kHz stereo. ~150 KiB instead of +31 MiB, no
wasm/CSP.
Since T14.3 the work runs in the content script page context (ADR-19), yielding
between frame batches and every 200 blocks — not in offscreen (Chrome keeps it
only as the staged save bridge) and not in the background page. Limits: 2 h
(decodeAudioData memory), 1.5 GiB output (`MAX_AUDIO_BYTES`, T15.1);
`TOO_LONG`/`TOO_BIG` checks before fetching. A failed chunk never changes the
selected MP3 bitrate or audio source (T14.6).

Code: [`src/background/mp3.js`](../src/background/mp3.js),
[`src/sites/youtube/content/pipeline.js`](../src/sites/youtube/content/pipeline.js),
[`src/background/stage-host.js`](../src/background/stage-host.js),
[`src/vendor/lamejs/`](../src/vendor/lamejs).

### ADR-9. `downloads` API for saving

Progress, cancellation, name uniquification (`conflictAction: 'uniquify'`)
and the browser's own download folder come for free; `saveFile` +
`eraseIfComplete` handle the cancel-in-save-window orphan.

Code: [`src/background/download.js`](../src/background/download.js).

### ADR-18 (phase 9). Intermediate files go to OPFS, not memory

The video pipeline held the whole file in memory (1 MiB chunk `parts` plus
mp4box batches), and the raised limits at the time (video 2 GiB, audio 1 GiB,
phase 10; since raised to 2.5/1.5 GiB in T15.1) left no room for that. The
T9.2 spike verified OPFS in the real contexts of
both target browsers — Brave 159, Chromium 159, Firefox 162, Firefox ESR
153.9 — writing a 120 MiB file in 1 MiB chunks with marker bytes, reading it
back, streaming it through a `blob:` URL, downloading it and deleting it:

- **Brave/Chromium offscreen document:** `getDirectory`, `createWritable`,
  `getFile`, `estimate` and `URL.createObjectURL` work; `chrome.downloads`
  does not exist there. The service worker sees the same per-origin OPFS root
  and has `chrome.downloads`, but no `URL.createObjectURL` (the SW realm's
  `URL` is the bare WHATWG constructor).
- **Firefox:** OPFS works in both extension contexts — the generated
  background page and the popup (`browser.extension.getViews()`); the
  `downloads` API works on extension pages.
- **`createSyncAccessHandle`** was absent in all four builds' contexts —
  staging is built on async `createWritable`.

Decision: a staging module (T9.3) writes a job's chunks sequentially to an
OPFS file (unique name per job id); at the end it calls `getFile()` →
`URL.createObjectURL(file)` **in the context that wrote the file** (offscreen
on Chromium, background page on Firefox) and hands the `blob:` URL to the
background, which saves it with `downloads.download` (ADR-9, unchanged) — a
service worker can fetch a blob URL created in the offscreen document, same
origin. `getFile()` returns a lazy handle: the pipeline never materializes the
file as one `ArrayBuffer` (measured: 120 MiB written in 99–244 ms with a
4–10 MB heap delta; the spike's full read-back is a measurement, not a
pipeline step; the download side reads from disk). Cleanup:
`root.removeEntry(name)` on every outcome plus a startup sweep of orphans
(T9.6).

Consequences: peak memory no longer scales with file size. Both media runners
are on staging — video in T9.4, MP3 in T9.5 (the decoded source is the one
buffer that stays in memory there: `decodeAudioData` needs the whole file).
Staged files survive service-worker sleep, so orphans are a real leak — the
startup sweep and per-outcome cleanup are mandatory. Quotas are
environment-dependent; the early numbers (Brave `estimate()` 2 GiB, Chromium
~10 GiB, Firefox ~1.6 GiB on a tmpfs profile) were under-reports or artifacts
— ADR-19 measured 2.5 GiB written cleanly in both browsers, and Firefox on a
real disk reports a 10 GiB quota. `QuotaExceededError` and OPFS failures must
still surface as clear job errors (T9.3) rather than a silent fallback. No
second backend: OPFS was present in both browsers.

Code: [`tools/opfs-spike.mjs`](../tools/opfs-spike.mjs) (the spike, T9.2);
implementation — T9.3–T9.6.

### ADR-19 (phase 14). Fetch, mux and MP3 run in the content script; the save bridge is chunk stream → OPFS staging → `downloads.download`

Context: the 2026-12-18 failure in the user's environment (log `18:10:29 UTC`,
Brave/Chrome 159, video `askyhXVzoLc`) — `job.error: NETWORK — медиа: Failed to
fetch` from the offscreen context, no HTTP status, `phase: request` (offset 0)
or `phase: body` (7–59 MiB), ~90 retries, and a silent quality downgrade
(1080p→…→240p). The plan's hypothesis: media requests from the extension
context (`chrome-extension://…/offscreen`) do not get through to googlevideo,
while the page origin does. T14.1 tested it before any code moved
(`tools/page-fetch-spike.mjs`, both target browsers, watch page, VISIONOS-resolved
URLs, `credentials: 'omit'`, URL unchanged), across three contexts: page main
world, content script (isolated world) and offscreen/background.

- **The failure is network-level, not context-level.** During a
  `net::ERR_CONNECTION_RESET` storm against googlevideo (reproduced in Brave on
  the user's video) all three contexts fail identically — `TypeError: Failed to
  fetch`, no status; a network capture logged the reset per request. When the
  network was healthy every context returned `206` — including a single 64 MiB
  read and a full production job (123,491,320 B, `Done ✓`) in both browsers.
  The offscreen document is not inherently broken and the page origin showed no
  proven advantage: the move to the page proceeds on the plan's other grounds
  (chunk resilience, no silent downgrade, the player's own origin and headers),
  not on an origin advantage. A second failure mode also appeared: googlevideo
  answered **403 mid-stream on one range** (repro 1: `bytes=4194304-5242879`,
  twice; a re-resolve did not help) — "link expired".
- **Page-origin fetch works in both browsers** (all `206` when healthy): no
  CORS, CSP or anti-bot penalty for the content script.
- **The save bridge**, all three candidates measured in both browsers:
  - page `blob:` → `downloads.download` from the background: Brave ✓; Firefox ✗
    — `Access denied for URL blob:https://www.youtube.com/…` (the downloads API
    cannot read a page-origin blob). Out.
  - `<a download>` on the page: same-origin blob ✓ with the correct name;
    a cross-origin URL navigates the tab (the attribute is ignored); no
    progress, no cancel. Out.
  - chunk stream → OPFS staging (extension origin) → `downloads.download`: ✓
    both — the existing ADR-18 mechanism, only fed from the page. Chosen.
- **Firefox OPFS quota is disk-derived.** The "~1.56 GiB" measured in T9.2
  (1,673,911,910 B on both origins; writes stop at ~1.67 GB with
  `QuotaExceededError`) is an artifact of the test profile sitting on tmpfs.
  With the profile on a real disk: quota 10,737,418,240 B (10 GiB) on both
  origins, and 2.6 GiB written cleanly to each (no error). `persist()` hangs in
  Firefox (>2 min, no result; `persisted()` stays false) — moot on disk. Brave's
  estimate (2 GiB) under-reports: 2.5 GiB (2,684,354,560 B) was written without
  an error and usage exceeded the estimate. The phase-15 caps (video 2.5 GiB,
  audio 1.5 GiB) fit on real disks in both browsers.

Decision:

1. Media transport, the mux and the MP3 pipeline run in the content script
   (page origin); the offscreen document makes no media requests. InnerTube
   resolution is owned by the background adapter (single source of truth,
   `AGENTS.md` §5.9), which asks the page via `PLAYER_FETCH` because the same
   request from the extension origin is rejected; the content script runs the
   client chain and returns the player, and the background caches it and picks
   the format.
2. Saving: the content script streams finished chunks (mux batches / MP3 frames)
   by message to the background; the staged OPFS file and its `blob:` URL are
   made as in ADR-18 — in the context that has both OPFS writes and
   `URL.createObjectURL` (offscreen on Chromium, background page on Firefox) —
   and `downloads.download` (ADR-9) saves it. The offscreen document survives
   strictly as the save bridge (T14.3 implemented it; T14.5 finalized the
   lifecycle while keeping the `offscreen` permission).
3. FF test profiles must sit on a real disk (`BROLOADER_TMP` in
   `tools/firefox-check.mjs`), never tmpfs; `QuotaExceededError` still surfaces
   as a clear job error (T9.3), and Brave's `estimate()` is not trusted as a cap.

Consequences:

- The content→background message path is the new throughput bottleneck for
  2.5 GiB streams — measured in T14.4: Brave ~38 MiB/s (base64 JSON), Firefox
  ~287 MiB/s (binary chunks); RSS of the browser process tree stays flat in
  Brave and rises by ~1–1.5× the file in Firefox only until GC runs.
- The pipeline dies with the tab (reload / SPA / close): `pagehide` and
  `yt-navigate-start` abort the pipeline, send `PIPELINE_FAILED(CANCELLED)`
  and `STAGED_CANCEL` for open handles (T14.4/T14.5), so the job ends and the
  staged file/URL are dropped; background tab guards (`onRemoved`/`onUpdated`)
  end missed jobs as `INTERRUPTED`, drop that tab's queued jobs, leave
  `saving` alone, release the slot and pump the queue; the 60 s `job.zombie`
  watchdog stays as the last resort (T14.5). Memory
  stays flat by the ADR-18 design (chunks go to the staged file; mp4box
  releases each batch; the MP3 pipeline's decoded source is the one in-memory
  buffer, bounded by the 2 h limit).
- A plain GET without Range on the itag-140 audio URL → **403 in every Firefox
  context** (Range GET → `206`), so the ANDROID muxed top-up path ("no Range")
  could not be tested against a real muxed URL: VISIONOS and JAW returned
  `muxed: []` in both browsers (`topup_empty` twice). Re-check when a muxed URL
  is available.
- Spike-found defects: the offscreen `tasks`-map collision on the old automatic
  downgrade path is obsolete since T14.3 (offscreen no longer runs tasks; the
  page pipeline deletes its map entry before the terminal message, and T14.6
  removed automatic quality downgrade entirely); the retry budget was raised
  to 8 attempts with a 15 s per-attempt timeout and capped backoff in T14.6;
  `staging.cancel_remove_failed` on every cancel (a `removeEntry` race) remains
  covered by orphan pruning and is handled separately from the chunk
  resilience task.
- The Chromium UUID-filename defect (troubleshooting §2) reconfirmed on a Brave
  production job; the extension survived via the MIME wrapper.

Implementation (T14.3, 2026-12-21):

- `background/jobs.js` sends `PIPELINE_RUN` to the job's tab and waits for
  `PIPELINE_PROGRESS` / `PIPELINE_DONE` / `PIPELINE_FAILED`; cancel sends
  `PIPELINE_CANCEL`. The content entry
  (`sites/youtube/content.js` → `content/pipeline.js`) starts `runFetch`,
  `runMux` or `runMp3` in the page context; all three now pull media with
  `shared/fetch-file.js` directly (no `MEDIA_*` hop), yield via `tick()` per
  chunk/batch, and still stop at 95 % so `saving` keeps 96–100 %. The old
  `MEDIA_OPEN`/`MEDIA_CHUNK`/`MEDIA_ABORT` bridge stays as a compatibility
  transport layer.
- Staged writes cross the message channel as `STAGED_OPEN` / `WRITE` /
  `FINISH` / `COPY` / `CANCEL` / `RELEASE` through
  `background/stage-host.js`: `offscreen.js` in Chrome is now only a staged
  host plus `OFFSCREEN_REVOKE` (blob URL lives in the context that created
  it), and Firefox calls the same host from its background page. `STAGED_COPY`
  copies the mux payload file to the final file inside the host, so the faststart
  copy never sends hundreds of MiB back to the page. The `offscreen` permission
  stays for that bridge; artifact size is ~1.88 MiB.
- Without a tab id and without the offscreen API (Node harnesses), `produce`
  falls back to the same runners locally. The pipeline map deletes a job's
  entry before sending the terminal message, so a retry cannot collide with
  the finished run. Tests: `test/pipeline.test.js` (bridge, staged fetch,
  cancel cleanup, event-loop yield), full suite 249/249; live Brave and
  Firefox: MP4 1080p with H.264 + AAC, faststart, MP3 128/192/320, sizes
  within ±3 % of labels.

Implementation (T14.4, 2026-12-23):

- Saving: `staging.js` flushes the OPFS writable every 32 MiB (without it
  Firefox kept the whole stream in memory: ~10 GiB RSS on 2.5 GiB); the
  `STAGED_WRITE` chunk is base64 in Chrome (JSON message serialization) and a
  copied binary `Uint8Array` in Firefox (structured clone). The host accepts
  both; `stage-host.js` writes the bytes to OPFS and `downloads.download`
  receives the `blob:` URL with `conflictAction: 'uniquify'` and the job
  filename. `saving` stays 96–100 %.
- Cleanup: `jobs.js` drops the job's staged file and derived keys and revokes
  the `blob:` URL on every terminal path (`runJob` finally, cancelled,
  `handlePipelineFailed`, ignored/resumed `handlePipelineDone`, zombie); a
  terminal pipeline failure also frees the slot and pumps the queue.
  `pipeline.js` tracks open staged handles; `installPipelinePagehide()` aborts
  active pipelines, sends `PIPELINE_FAILED(CANCELLED)` and cancels open
  handles on `pagehide`. `pruneStaleStaging` stays as the boot-time safety net.
- Verification (`tools/staging-check.mjs`, scenario `scale`, synthetic 2.5 GiB
  stream through the real `STAGED_*` → OPFS → `downloads.download` path):
  - Brave: 2,684,354,560 B written and downloaded in ~67 s (~38 MiB/s),
    file size exact, extension `.mp4` kept (the name is a UUID — the known
    troubleshooting §2 defect), RSS tree delta ~34 MiB, staging empty, blob URL
    revoked, no in-progress downloads.
  - Firefox: 2,684,354,560 B written and downloaded in ~9 s (~287 MiB/s),
    name `broloader-scale25.mp4`, size exact, RSS tree peak ~2.5–4 GiB above
    baseline (~1–1.5× the file, Firefox IPC structured-clone buffers awaiting
    GC; RSS returns to baseline after GC), staging empty, blob revoked, no
    in-progress downloads.
  - `tools/staging-check.mjs` passes all 5 scenarios (big, cancel, reload,
    error, scale) in both browsers; reload now expects the page-side job to be
    cancelled by `pagehide` (idle, no file), matching the T14.4 cleanup; the
    final reload/SPA/close UX and tests are T14.5.
- Tests: `test/pipeline.test.js` (pagehide cleanup), `test/staging.test.js`
  (32 MiB flush cadence), `test/jobs.test.js` (terminal pipeline failure after
  SW restart drops staged files, revokes blob URL, clears `storage.session`).

Implementation (T14.5, 2026-12-24):

- `jobs.js` derives `downloading → processing` from stage progress (mux ≥ 75 %,
  mp3 ≥ 40 %; `saving` is never lowered) and broadcasts state changes even
  inside the 250 ms progress throttle. The page pipeline aborts on
  `yt-navigate-start` as well as `pagehide` (`PIPELINE_FAILED(CANCELLED)` +
  `STAGED_CANCEL`).
- Tab lifecycle guards: `tabs.onRemoved` and `tabs.onUpdated` interrupt a
  tab's live non-`saving` jobs as `INTERRUPTED` (closing, reload
  `status: 'loading'`, or URL change to another media; same-watch URL changes
  with extra params do not interrupt). The tab's queued jobs are dropped with a
  terminal error; `saving` keeps running because `downloads` lives in the
  background. Staged files/blob URLs are dropped, the slot is freed and the
  queue pumps; other tabs' jobs are untouched. `job.zombie` remains the 60 s
  fallback if the background missed the event. `errorInterrupted` wording is
  now generic («загрузка прервана, попробуйте ещё раз»).
- `keep-alive.js` stays: in Firefox the background event page still
  orchestrates the queue and hosts the staged bridge (`chrome.alarms` every
  15 s while there is work); in Chrome incoming task messages wake the service
  worker and offscreen is only the save bridge closed 10 s after the queue
  drains. The `offscreen` permission stays; manifest/build/verify-release
  checks are unchanged.
- Tests: `test/jobs-queue.test.js` (reload on one tab interrupts its active
  job, queued job of another tab starts; SPA URL change vs same-watch URL;
  tab close drops active+queued jobs of that tab while another tab's job
  starts; reload drops a queued job without touching the active one),
  `test/jobs.test.js` (processing transitions, `saving` survives tab close),
  `test/messaging.test.js` (tab cache invalidation on `onRemoved`).

Implementation (T14.6, 2026-12-24; limits T15.1, T15.2; alignment T16.1):

- Chunk resilience: `shared/fetch-file.js` repeats only the current Range
  chunk (or the pre-first-byte part of a `noRange` whole request) up to 8
  attempts, with a 15 s timeout per request/body attempt and capped backoff
  (250 → 500 → 1000 ms, cap 1000 ms). Accepted chunks, progress and already
  downloaded streams stay; exhaustion surfaces `NETWORK`/`TIMEOUT` with
  `offset`/`end`/`attempt`/`phase`/`status`/`errorName`. `403`/`410` still
  yields `FORBIDDEN` immediately.
- No automatic quality loss: automatic video downgrade was removed. Exhausted
  chunk retries end the job with a clear error; `FORBIDDEN`
  triggers one `retryPlan` force re-resolve and continues the same selected
  option, while a vanished format yields `NO_FORMATS`/`UNPLAYABLE`; the chosen
  video height and MP3 bitrate/source are never substituted.
- Limits raised in T15.1: video 2.5 GiB, audio 1.5 GiB, MP3 duration stays
  2 h; T15.2 updated the controls/popup notes and `TOO_BIG` messages
  («больше 2,5 ГБ» / «больше 1,5 ГБ»; error «файл больше 2,5 ГБ» / «файл
  больше 1,5 ГБ»).
- T16.1 aligned the pills with the YouTube action buttons vertically
  (`#broloader-actions { align-self: flex-start }`); the DOM contract checks
  height, top, bottom and center within ±1 px in Brave and Firefox.

Evidence for the phase-14 decision: `dist/screenshots/page-fetch-spike-{brave,firefox-overlay}.png`
and the spike's JSON reports (statuses, times, sizes per probe; not committed).

Code: [`tools/page-fetch-spike.mjs`](../tools/page-fetch-spike.mjs),
[`tools/firefox-check.mjs`](../tools/firefox-check.mjs) (`BROLOADER_TMP`),
[`src/sites/youtube/content/pipeline.js`](../src/sites/youtube/content/pipeline.js),
[`src/background/stage-host.js`](../src/background/stage-host.js),
[`src/offscreen/offscreen.js`](../src/offscreen/offscreen.js);
implementation — T14.2–T14.6.

## UI

### ADR-7. Custom combobox + portal list in `document.body`

`ytd-menu-renderer` has `overflow: hidden auto`, so a list nested into the
control is clipped (verified on the live page). A native `<select>` cannot be
styled as a YouTube pill anyway. Hence: custom `role="combobox"` triggers and
the open list rendered as a portal — `#broloader-portal`, `position: fixed`,
opaque background, coordinates from `trigger.getBoundingClientRect()`, flip
up when short, clamped to the viewport.

Modes (`full`/`compact`/`hidden`) are chosen **by measurement, not by media
queries**: free space fluctuates (298–394 px on the same video), so the code
applies a mode, measures `scrollWidth`, and steps down; 12 px slack counted
with `margin-right`, because `flex-wrap` would wrap the whole action row.
Pill height is synchronized with the YouTube action buttons by measurement
(`syncPillHeight`, `--broloader-pill-height`, T2.7); vertical alignment uses
`align-self: flex-start` on `#broloader-actions` and the DOM contract checks
height/top/bottom/center within ±1 px (T16.1). Selecting an item starts
the download immediately — there is no separate "Download" button.

Code: [`src/sites/youtube/content/controls.js`](../src/sites/youtube/content/controls.js),
[`portal.js`](../src/sites/youtube/content/portal.js),
[`injector.js`](../src/sites/youtube/content/injector.js),
[`style.css`](../src/sites/youtube/content/style.css).

### ADR-11 (refactor). No innerHTML anywhere — Trusted Types

youtube.com enables Trusted Types: `innerHTML` assignment throws `TypeError`
(verified). Everything is built with `createElement`/`textContent`/`append`;
page text is never interpolated into HTML/CSS/filenames unsanitized. The
release gate (`tools/verify-release.mjs`) forbids `innerHTML`, `eval(`,
`new Function`, `outerHTML`, `insertAdjacentHTML` in the bundle.

Code: all of [`src/`](../src), gate in
[`tools/verify-release.mjs`](../tools/verify-release.mjs).

## Runtime state

### ADR-8. Job state in `storage.session`

MV3 sleeps the service worker; a page reload kills the content side. The job
queue's snapshot (`jobs` key) and the InnerTube cache live in
`storage.session`, so UI merely displays state that background owns, and a
reload does not cancel a download. Firefox additionally needs
`chrome.alarms` keep-alive because the event page is unloaded on idle.

Code: [`src/background/jobs.js`](../src/background/jobs.js),
[`src/background/keep-alive.js`](../src/background/keep-alive.js).

### ADR-12 (refactor). Measured audio order, remembered preference

Both lists go from high quality to low (`1080p` first, `MP3 320` first) —
`AUDIO_BITRATES` is declared descending and no UI re-sorts (AGENTS.md rule:
the UI displays what background produced). The default stays `mp3_192`, not
the first item. The last picked quality is kept as an internal preference
(`youtube:prefs` in `storage.local`), not a user setting (ADR-15).

Code: [`src/sites/youtube/constants.js`](../src/sites/youtube/constants.js),
[`picker.js`](../src/sites/youtube/background/picker.js),
[`preferences.js`](../src/sites/youtube/preferences.js).

## Refactor decisions (multi-site phase)

### ADR-13. Site registry + per-context adapters

The core (background, content entry, popup) must not import a concrete site,
so a second site can be added without touching them. Three seams: the
metadata registry `src/sites/index.js` (pure — importable from popup, tests,
docs), `src/background/sites.js` and `src/content/sites.js` (adapter
registries). Message fields stay backward compatible: `siteId` defaults to
`youtube`, media ids are still named `videoId` until a real second site
forces the rename.

Code: [`src/sites/index.js`](../src/sites/index.js),
[`src/background/sites.js`](../src/background/sites.js),
[`src/content/sites.js`](../src/content/sites.js); contract in
[`docs/sites/adding-a-site.md`](sites/adding-a-site.md).

### ADR-14. Dev-only journal; release build carries no log code

The ring-buffer journal, the diagnostics UI and the log strings exist only in
the dev build. Mechanism, not discipline: `shared/log.js` and
`background/log-store.js` are thin facades aliased to no-op versions in the
release build; entries split (`index-dev.js`/`popup-dev.js` vs `index.js`/
`popup.js`); `_locales` loses the diagnostics-only keys in release (both the
copied tables and the tables inlined into bundles). Verified by
`npm run verify:release` — forbidden strings, DOM hacks, remote code, size,
manifests.

Code: [`src/diagnostics/`](../src/diagnostics),
[`tools/verify-release.mjs`](../tools/verify-release.mjs); details in
[`docs/logging.md`](logging.md).

### ADR-15. Popup as a showcase; YouTube settings removed

The popup becomes the project's face: description, supported-sites list from
the registry, donate screen, fallback download (kept for the `hidden` mode),
permissions section, version. The old settings (default video/audio, filename
template, language, folder) were deleted: language comes from the browser,
the filename template stays at its default, and the last picked quality is an
internal preference (ADR-12). Diagnostics live only in the dev build.

Code: [`src/popup/`](../src/popup), [`src/shared/wallets.js`](../src/shared/wallets.js).

### ADR-16. Donate: local QR SVGs, no runtime library, no external services

QR codes are static SVGs generated once from the wallet addresses
(`tools/make-qr.mjs`, dev dependency `qrcode`) and copied into the package
(`qr/*.svg`). The runtime shows an `<img>`; nothing contacts an external QR
service, and no QR library ships. Wallet addresses are canonical and covered
by tests (base58 round-trip for SOL, bech32 checksum for BTC, hex length for
ETH) and are never logged.

Code: [`tools/make-qr.mjs`](../tools/make-qr.mjs),
[`src/shared/wallets.js`](../src/shared/wallets.js),
[`assets/qr/`](../assets/qr).

### ADR-17 (refactor). Release cycle: tags → GitHub Actions; `/release` and `/release_patch`

Version lives only in `package.json`; working commits never bump it. The
major (`/release`) and patch (`/release_patch`) commands are the only writers
of version, tag and GitHub Release: they run the gates, archive the
`Unreleased` changelog into `docs/releases/vX.Y.Z.md`, commit
`chore(release): vX.Y.Z`, tag, push, and let a tag-triggered GitHub Actions
workflow build `dist/chrome`/`dist/firefox`, pack the zip archives and publish
the Release. Manual `git tag`/`git push` outside these commands is forbidden.
(Implementation of the commands and workflow: phase 7, T7.1–T7.5.)

Code: [`tools/changelog.mjs`](../tools/changelog.mjs) (T7.1),
[`tools/package.mjs`](../tools/package.mjs) and
[`tools/release.mjs`](../tools/release.mjs) (T7.2 — zip archives and the release
scenario) exist, as does
[`.github/workflows/release.yml`](../.github/workflows/release.yml) (T7.3 —
tag push builds the release and publishes the GitHub Release; `workflow_dispatch`
with `dry_run` builds the artifacts only). The OpenCode commands
[`release.md`](../.opencode/commands/release.md) and
[`release_patch.md`](../.opencode/commands/release_patch.md) (T7.4) exist:
they run the scenario and nothing else touches the version or the tag.