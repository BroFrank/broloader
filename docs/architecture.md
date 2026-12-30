# Architecture

> **Status:** current (phase 16, T17.1, 2026-12-29). Describes the code as it
> stands on `main`. Hard invariants and rules live in
> `../AGENTS.md` (Russian); task history in `../TASKS.md`.

BroLoader is a local Manifest V3 browser extension (Brave/Chrome and Firefox)
that puts two pill-shaped dropdowns on the YouTube watch page — video quality
and audio quality, each labelled with the file size — and starts the download
as soon as an option is picked. This page covers the execution contexts, the
message channel, the job lifecycle, storage, permissions, the site boundary and
the directory layout.

```
┌────────────────────── youtube.com (content script) ──────────────────────┐
│ content/index.js      site detection, boot marker, error traps            │
│ sites/youtube/content.js  adapter: init / handleMessage / cleanup         │
│   injector.js         anchor, measured modes, SPA events, observers       │
│   controls.js         two comboboxes, states, progress rendering          │
│   portal.js           the open list, portaled into document.body          │
│   media-streams.js    compatibility MEDIA_* stream registry               │
│   pipeline.js         page-side runFetch/runMux/runMp3 + STAGED_* bridge  │
│   innertube.js        InnerTube chain — runs in the PAGE context (§3)     │
└──────────────────────────────┬───────────────────────────────────────────┘
                               │ runtime / tabs messaging (§2)
┌──────────────────────────────▼───────────────────────────────────────────┐
│ background (Chrome: service worker / Firefox: background page)            │
│  app.js            shared wiring: message channel, jobs, permissions      │
│  index.js          release entry (no journal)                             │
│  index-dev.js      dev entry (+ log store, log messages, lifecycle logs)  │
│  jobs.js           job states, storage.session, lifecycle, retries        │
│  queue.js          pure FIFO policy: one running slot, queued tail        │
│  staging.js        OPFS disk staging of the result file (ADR-18)          │
│  stage-host.js     STAGED_* host: writes/copies/cleans staged files       │
│  download.js       downloads API: save, progress, cancel, erase-if-done   │
│  mux.js / mp3.js   runners, bundled into the page pipeline (§1, §3)       │
│  keep-alive.js     chrome.alarms, Firefox only                            │
└──────────────────────────────┬───────────────────────────────────────────┘
                               │ PIPELINE_*/STAGED_* messages (single channel)
┌──────────────────────────────▼───────────────────────────────────────────┐
│ offscreen document (Chrome) — offscreen/offscreen.{html,js}               │
│  Save bridge only: STAGED_* host → OPFS staged file → blob: URL, revoke   │
│  No media requests, no mux.js, no mp3.js.                                 │
│ Firefox runs the same stage-host.js directly in the background page.      │
└───────────────────────────────────────────────────────────────────────────┘
```

## 1. Execution contexts

| Context | Manifest | Code | Notes |
|---|---|---|---|
| Content script | `content_scripts` (`document_idle`, main frame only) | [`src/content/index.js`](../src/content/index.js) | The only context on the page. Sets the `data-broloader` marker, delegates to the site content adapter. Since T14.3 it also runs the media pipeline (`fetch-file.js`, `runFetch`/`runMux`/`runMp3`, ADR-19) in the page origin, yielding the event loop between chunks/batches. |
| Background | Chrome: `background.service_worker`; Firefox: `background.scripts` | [`src/background/app.js`](../src/background/app.js) | One shared wiring; the two entries differ only by the dev journal. Owns job state/queue, InnerTube resolution, staged-host routing and saving. The service worker can sleep — see storage below. |
| Offscreen | `offscreen` permission (Chrome only) | [`src/offscreen/offscreen.js`](../src/offscreen/offscreen.js) | Save bridge only (staged host): OPFS writes and `URL.createObjectURL` live where the file is staged, since Chromium drops a page-origin blob on download. No media requests, no mux/MP3 runners. Firefox has no offscreen API and runs `stage-host.js` directly in the background page. |
| Popup | `action.default_popup` | [`src/popup/popup.js`](../src/popup/popup.js) | Release entry; `popup-dev.js` adds the diagnostics slot. Also offers the fallback download when the controls are `hidden`. |

The manifest is generated, never hand-edited: `manifests/base.json` plus the
`chrome.json`/`firefox.json` overrides, version from `package.json`
([`build.mjs`](../build.mjs)). Firefox lacks `background.service_worker`, so
both manifests are built from one base ([`manifests/`](../manifests)).

## 2. Message flow

One channel for the whole extension — [`src/shared/messaging.js`](../src/shared/messaging.js).
No direct `runtime.sendMessage` from UI code (AGENTS.md §5.8).

- Request `{ type, payload }` → response `{ ok: true, data }` or
  `{ ok: false, error: { code, message } }`; timeout 8 s.
- Errors carry a code from [`src/shared/errors.js`](../src/shared/errors.js)
  (`LOGIN_REQUIRED`, `UNPLAYABLE`, `TOO_BIG`, `TOO_MANY_JOBS`, `CANCELLED`, …)
  so the sender can localize the reason.
- `onMessage` handles the Chrome/Firefox split (Chrome needs
  `sendResponse` + `return true`, Firefox understands a promise).
- `sendToBackground`, `sendToTab(tabId, …)` and `broadcastToTabs` (progress).
  The tab list is cached for 30 s and invalidated on tab events — a lost
  terminal broadcast used to leave a control stuck in `busy`.
- The page pipeline receives `PIPELINE_RUN` / `PIPELINE_CANCEL` from the
  background and answers progress/result with `PIPELINE_PROGRESS` /
  `PIPELINE_DONE` / `PIPELINE_FAILED`. Its staged writes travel as
  `STAGED_OPEN`/`WRITE`/`FINISH`/`COPY`/`CANCEL`/`RELEASE` to the host
  (`stage-host.js`): in Chrome the offscreen document receives the content
  script's `STAGED_*` messages directly (the background skips them in
  `onMessage`), so a service-worker sleep mid-write does not break the message
  channel; Firefox handles the same messages in its background page.
  `STAGED_COPY` (faststart payload → final file) runs inside the host so large
  files do not bounce back to the page. `OFFSCREEN_REVOKE` revokes a Chrome
  blob URL in the offscreen document where it was created.
- The compatibility `MEDIA_*` bridge still exists: `media-source.js` drives a
  tab's `media-streams.js` via `MEDIA_OPEN`/`MEDIA_CHUNK`/`MEDIA_ABORT`; the
  Chrome offscreen document lacks `tabs`, so `MEDIA_RELAY` relays tab requests
  through the background (`canSendToTab` picks the transport). The main T14.3
  pipeline does not use it — it fetches media directly from the content
  script.
- Progress: `jobs.js` broadcasts `JOB_PROGRESS` to YouTube tabs (throttled to
  250 ms); controls render it, the popup reads job state instead.

Core message types live in [`src/shared/constants.js`](../src/shared/constants.js)
(`MESSAGE`): `PING`, `GET_FORMATS`, `PLAYER_FETCH`, `GET_JOBS`, `START_JOB`,
`JOB_PROGRESS`, `CANCEL_JOB`, the `PIPELINE_*` family
(`RUN`/`PROGRESS`/`DONE`/`FAILED`/`CANCEL`), the `STAGED_*` family
(`OPEN`/`WRITE`/`FINISH`/`COPY`/`CANCEL`/`RELEASE`), `OFFSCREEN_REVOKE`, the
compatibility `MEDIA_*` family (`MEDIA_OPEN`/`MEDIA_CHUNK`/`MEDIA_ABORT`,
`MEDIA_RELAY`), `CONTENT_PING`, `GET_PERMISSIONS`, `REQUEST_PERMISSIONS`.
Journal messages (`log_append`, …) live in
[`src/diagnostics/constants.js`](../src/diagnostics/constants.js) so they
never reach the release bundle.

**Format resolution runs from the page, not from the worker.** A direct
InnerTube request from the service worker gets 403 (anti-bot), so the chain is:
`GET_FORMATS` (popup/controls → background) → `jobs.js` calls the site
adapter → the adapter sends `PLAYER_FETCH` to the watch tab → the content
script runs the InnerTube chain in the page context
([`src/sites/youtube/innertube.js`](../src/sites/youtube/innertube.js)) → the
normalized player is cached (memory, then `storage.session`) and returned.
Client chain and headers: AGENTS.md §8; the code is the source of truth
([`src/sites/youtube/background/api.js`](../src/sites/youtube/background/api.js),
[`formats.js`](../src/sites/youtube/background/formats.js),
[`picker.js`](../src/sites/youtube/background/picker.js)).

## 3. Job lifecycle

[`src/background/jobs.js`](../src/background/jobs.js) owns the queue. States:
`queued → resolving → downloading → processing → saving → done | error |
cancelled`. Exactly one job runs at a time (`MAX_RUNNING_JOBS = 1`); further
`START_JOB` requests enqueue FIFO (cap `MAX_QUEUED_JOBS`, then `TOO_MANY_JOBS`;
the queue logic lives in [`src/background/queue.js`](../src/background/queue.js)).

1. **Start** (`START_JOB`): the option must belong to the site and the media;
   the slot is taken when the job leaves `queued` — a queued job re-resolves
   the player with fresh links when it starts. Limits are checked before any
   byte is fetched (`TOO_BIG` over 2.5 GiB for video / 1.5 GiB for audio,
   `TOO_LONG` for MP3 over 2 h — items are annotated, not hidden).
2. **Resolve**: `resolvePlayer` through the tab (§2); on 403/410 one fresh
   re-resolve (`retryPlan`), then the error. The one-retry budget also works
   after a service-worker restart (`forbiddenRetried` in the snapshot,
   `handlePipelineFailed` → `retryPipelineForbidden`).
3. **Work**: the background dispatches `PIPELINE_RUN` to the tab's content
   script (`sites/youtube/content/pipeline.js`, ADR-19/T14.3); the page origin
   fetches googlevideo directly (`shared/fetch-file.js`, 1 MiB Range chunks)
   and yields the event loop between chunks/batches:
   - split video (separate video + audio streams) → `runMux`: mp4box.js,
     faststart `moov`, batches go through `STAGED_*` straight to the staged
     file; `STAGED_COPY` assembles the faststart file in the host; muxed itag
     18 → a single plain fetch (`runFetch`);
   - MP3 → `runMp3`: fetch → `decodeAudioData` → lamejs → staged file on disk
     (ADR-18) through `STAGED_*`; the decoded source is the only buffer that
     stays in memory in the page.
   - Progress map: mux 0–50 video / 50–75 audio / 75–95 finalize; MP3 0–40
     fetch / 40–55 decode / 55–95 encode. Runners report
     `PIPELINE_PROGRESS` and stop at 95; `saving`/`done` covers 96–100.
     State follows the stage: `downloading` while fetching, `processing`
     once muxing starts (mux ≥ 75 %) or MP3 encoding starts (mp3 ≥ 40 %);
     `saving` is never lowered by late progress.
   - Without a tab or offscreen API (Node harnesses) `produce` runs the same
     runners directly in the background context.
   - Network failure or timeout of a stream surfaces a clear error with details
     (`offset`/`end`/`attempt`/`phase`/`status`) after the chunk retry budget
     (8 attempts, 15 s timeout per attempt, capped backoff; only the current
     chunk is repeated); the selected height/bitrate and source are never
     changed automatically.
4. **Save**: [`src/background/download.js`](../src/background/download.js) —
   the `downloads` API with `conflictAction: 'uniquify'`; filename from
   [`src/shared/filename.js`](../src/shared/filename.js)
   (`{title} [{videoId}] {quality}.{ext}`, sanitized, ≤ 180 chars). If a
   cancel lands while the file is being written, `eraseIfComplete` removes the
   orphan (fixed in 0.8.1). Staged writes flush to OPFS every 32 MiB; Firefox
   sends 1 MiB chunks as binary arrays, Chrome as base64 (T14.4). Terminal
   paths drop the staged file and revoke its `blob:` URL.
5. **Cancel** (click on a `busy` control / `CANCEL_JOB`): `cancelJob` drops
   the staged file, sends `PIPELINE_CANCEL` to the tab (the page aborts the
   fetch/encoding and its cleanup sends `STAGED_CANCEL`), and in the save
   window erases a complete download. On `pagehide` or a YouTube SPA
   transition (`yt-navigate-start`) the content script aborts active pipelines
   itself, sends `PIPELINE_FAILED(CANCELLED)` and cancels open staged handles
   (T14.4/T14.5), so the job ends as `cancelled` and frees the slot.
6. **Tab lifecycle** (T14.5): tab guards (`tabs.onRemoved`, `tabs.onUpdated`)
   are the safety net when the page-side abort message is lost. Closing a tab
   interrupts every live non-`saving` job bound to it; reload (`status:
   'loading'`) interrupts them as well; a URL change interrupts only when the
   tab leaves the job's media (same watch URL with extra params stays). Queued
   jobs of that tab are dropped too (their pipeline never started); a job in
   `saving` is left alone because the `downloads` API lives in the background.
   Interrupted jobs end as `INTERRUPTED` (with a clear reason in the journal),
   their staged files and blob URLs are dropped, the slot is released and the
   queue pumps.
7. **Watchdogs**: 25 s without progress logs `job.stalled` (dev journal).
   A running job without a controller — a *zombie* restored from
   `storage.session` whose pipeline died with the previous page instance — is
   retired after a wider grace (60 s of silence): terminal `error` with code
   `INTERRUPTED`, `job.zombie` in the journal, and the queue pumps on. Without
   this the zombie would hold the only slot forever. This remains the last
   resort when the background itself was unloaded and missed the tab events
   (or the tab event never arrived). The watchdog also starts on restore
   (`loadJobs`), otherwise after an SW restart it never ticks.

State lives in `storage.session` (snapshot key `jobs`), so a sleeping service
worker or a remount within the same live page does not lose the job; on boot
the queue is restored and `busy` controls re-attach. A reload, SPA transition
or closing of the tab kills the page pipeline, so those jobs are cancelled /
`INTERRUPTED` as described above instead of lingering as `busy`. Firefox
additionally arms `chrome.alarms`
(15 s) while there is work — a running job *or a non-empty queue* — because
the event page is unloaded on idle and hosts the staged side; Chrome closes
the offscreen save bridge 10 s after the queue drains
([`src/background/keep-alive.js`](../src/background/keep-alive.js)). Between
two queued jobs the page must not sleep exactly when the queue asks for the
slot.

## 4. Storage

| Area | Keys | What |
|---|---|---|
| `storage.session` | `jobs` | Snapshots of active jobs — survives SW sleep and page reloads (`jobs.js`). |
| `storage.session` | `player:<videoId>` | InnerTube response cache, TTL 10 min; negative cache of a failed chain, TTL 3 min (`sites/youtube/background/api.js`). |
| `storage.local` | `youtube:prefs` | Internal control preferences — `lastVideo`/`lastAudio` only, no UI (`sites/youtube/preferences.js`). |
| `storage.local` | `log:head`, `log:chunk:*`, `log:errors`, `debug` | Dev-only journal ring buffer (~800 events / 256 KiB / 100 errors) — `src/diagnostics/`, absent in the release build. |
| OPFS `staging/` | one file per job | Not `storage.*`: the result file written chunk by chunk while a job runs ([`src/background/staging.js`](../src/background/staging.js), ADR-18). Removed on every outcome (`done`/`error`/`cancelled`) and swept at background start (`pruneStaleStaging`). |

`storage.sync` is not used (the user settings were removed in the refactor,
T3.4). No cookies, no tokens, no telemetry; nothing leaves the machine.

## 5. Permissions

From [`manifests/base.json`](../manifests/base.json) and the overrides:

- `permissions`: `storage`, `downloads`, `clipboardWrite` (donate copy in
  Firefox); Chrome adds `offscreen`, Firefox adds `alarms` (keep-alive).
- `host_permissions`: `*://*.youtube.com/*`, `*://*.googlevideo.com/*` — media
  fetches now run in the page origin (content script), with host permissions
  kept as a safety net and for the compatibility bridge. No `<all_urls>`, no
  `cookies`.
- CSP: `script-src 'self'; object-src 'self'` — no remote code, no eval.
- Host-permission checks and the request dialog run in the background
  (`GET_PERMISSIONS` / `REQUEST_PERMISSIONS`,
  [`src/shared/permissions.js`](../src/shared/permissions.js)); the patterns
  come from the manifest, the single source of truth. Controls and popup show
  the missing-permission state and a "Grant" action when the dialog was denied.

## 6. Site boundary (adapters)

The core never imports a concrete site; everything site-specific lives under
`src/sites/<id>/`. Three seams, enforced by `test/sites.test.js`:

- [`src/sites/index.js`](../src/sites/index.js) — the registry: metadata
  (`id`, `name`, `status`, `matches`) and pure functions (`parsePage`). No DOM,
  no network imports; the popup and the docs use it as the single site list.
- [`src/background/sites.js`](../src/background/sites.js) — background adapter
  registry; the adapter (e.g. `sites/youtube/background.js`) exposes
  `resolvePlayer`, `buildFormatOptions`, `findOption`, limits, `filenameTokens`.
- [`src/content/sites.js`](../src/content/sites.js) — content adapter registry;
  the adapter exposes `init` / `handleMessage` (`PLAYER_FETCH`, `CONTENT_PING`)
  / `cleanup`.

`src/content/index.js` resolves the site from `location.href` via
`getSiteForUrl` and delegates; on an unsupported URL it exits quietly.
`jobs.js` reaches site functions only through `getBackgroundSite(siteId)`
(default `youtube` — the `siteId` field is temporary compatibility; media ids
are still called `videoId` until a second site actually lands). The full
contract and the steps to add a site:
[`docs/sites/adding-a-site.md`](sites/adding-a-site.md).

## 7. Directory layout

The authoritative tree with one-line comments is in
[`docs/README.md`](README.md). In short:

```
src/background/   core wiring, jobs, queue (FIFO policy), staging (OPFS),
                  stage-host (STAGED_* bridge), download, mux, mp3 runners,
                  media-source (compat MEDIA_* bridge), keep-alive; sites.js
src/content/      content entry; sites.js (content adapter registry)
src/diagnostics/  dev journal: index, store, report, redact, throttle, noop*
src/offscreen/    offscreen document (Chrome): staged host / save bridge only
src/popup/        popup: release entry, dev entry, diagnostics, donate
src/shared/       platform, messaging, constants, errors, bytes, filename,
                  i18n, mode, progress, permissions, wallets, log (facade)
src/sites/        index.js (registry) + youtube/ (all site code)
src/vendor/       mp4box.js, lamejs — bundled locally, no remote code
```

Build modes (dev with journal / release without), the manifests and the
release gate live in [`docs/build.md`](build.md); the journal mechanism itself
lives in [`docs/logging.md`](logging.md).

## 8. Related documents

- [`README.md`](README.md) — index and repository tree.
- [`decisions.md`](decisions.md) — why the architecture is the way it is.
- [`sites/adding-a-site.md`](sites/adding-a-site.md) — the site contract.
- [`sites/youtube.md`](sites/youtube.md) — YouTube facts: DOM, modes, portal,
  InnerTube chain, sizes, limits.
- [`media/mp4-mux.md`](media/mp4-mux.md) — chunked fetch and MP4 muxing.
- [`media/mp3.md`](media/mp3.md) — the MP3 transcode pipeline.
- [`logging.md`](logging.md) — the dev-only journal.
- [`ui/content-controls.md`](ui/content-controls.md),
  [`ui/popup.md`](ui/popup.md), [`build.md`](build.md),
  [`testing.md`](testing.md), [`troubleshooting.md`](troubleshooting.md) —
  the interfaces, the build, the checks and the operational pitfalls.