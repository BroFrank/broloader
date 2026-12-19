# Architecture

> **Status:** current (phase 13, T13.1, 2026-12-18). Describes the code as it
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
│   innertube.js        InnerTube chain — runs in the PAGE context (§3)     │
└──────────────────────────────┬───────────────────────────────────────────┘
                               │ runtime / tabs messaging (§2)
┌──────────────────────────────▼───────────────────────────────────────────┐
│ background (Chrome: service worker / Firefox: background page)            │
│  app.js            shared wiring: message channel, jobs, permissions      │
│  index.js          release entry (no journal)                             │
│  index-dev.js      dev entry (+ log store, log messages, lifecycle logs)  │
│  jobs.js           job states, storage.session, retries, fallback         │
│  queue.js          pure FIFO policy: one running slot, queued tail        │
│  staging.js        OPFS disk staging of the result file (ADR-18)          │
│  download.js       downloads API: save, progress, cancel, erase-if-done   │
│  mux.js / mp3.js   orchestration; the heavy work runs offscreen (§1)      │
│  keep-alive.js     chrome.alarms, Firefox only                            │
└──────────────────────────────┬───────────────────────────────────────────┘
                               │ offscreen_* messages (Chrome) / direct calls
┌──────────────────────────────▼───────────────────────────────────────────┐
│ offscreen document (Chrome) — offscreen/offscreen.{html,js}               │
│  mux:  Range chunks (1 MiB) → mp4box.js → staged file, faststart moov    │
│  mp3:  fetch → decodeAudioData → lamejs → staged file (OPFS)             │
│ Firefox runs the same mux.js/mp3.js modules in the background page.       │
└───────────────────────────────────────────────────────────────────────────┘
```

## 1. Execution contexts

| Context | Manifest | Code | Notes |
|---|---|---|---|
| Content script | `content_scripts` (`document_idle`, main frame only) | [`src/content/index.js`](../src/content/index.js) | The only context on the page. Sets the `data-broloader` marker, delegates to the site content adapter. |
| Background | Chrome: `background.service_worker`; Firefox: `background.scripts` | [`src/background/app.js`](../src/background/app.js) | One shared wiring; the two entries differ only by the dev journal. The service worker can sleep — see storage below. |
| Offscreen | `offscreen` permission (Chrome only) | [`src/offscreen/offscreen.js`](../src/offscreen/offscreen.js) | MP4 muxing and MP3 encoding never run on the main thread or in the worker: `decodeAudioData` and mp4box are heavy. Firefox has no offscreen API, so the same modules execute in the background page. |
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
- The Chrome offscreen document supports only `runtime` (no `tabs`), so the
  media bridge relays tab requests through the background (`MEDIA_RELAY`:
  offscreen → background → tab, `canSendToTab` picks the transport; the
  outer timeout carries a margin over the inner one). Firefox runs the
  pipeline in the background page, where `sendToTab` works directly.
- Progress: `jobs.js` broadcasts `JOB_PROGRESS` to YouTube tabs (throttled to
  250 ms); controls render it, the popup reads job state instead.

Core message types live in [`src/shared/constants.js`](../src/shared/constants.js)
(`MESSAGE`): `PING`, `GET_FORMATS`, `PLAYER_FETCH`, `GET_JOBS`, `START_JOB`,
`JOB_PROGRESS`, `CANCEL_JOB`, the `OFFSCREEN_*` family, the `MEDIA_*` family
(`MEDIA_OPEN`/`MEDIA_CHUNK`/`MEDIA_ABORT`, `MEDIA_RELAY`), `CONTENT_PING`,
`GET_PERMISSIONS`, `REQUEST_PERMISSIONS`. Journal messages (`log_append`, …)
live in [`src/diagnostics/constants.js`](../src/diagnostics/constants.js) so
they never reach the release bundle.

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
   byte is fetched (`TOO_BIG` over 2 GiB for video / 1 GiB for audio,
   `TOO_LONG` for MP3 over 2 h — items are annotated, not hidden).
2. **Resolve**: `resolvePlayer` through the tab (§2); on 403/410 one fresh
   re-resolve (`retryPlan`), then the error.
3. **Work**:
   - split video (separate video + audio streams) → `runMux`: Range chunks of
     1 MiB, mp4box.js, faststart `moov`, batches go straight to the staged
     file; muxed itag 18 → a single plain fetch;
   - MP3 → `runMp3` (offscreen in Chrome, background page in Firefox):
     fetch → `decodeAudioData` → lamejs → staged file on disk (ADR-18);
     the decoded source is the only buffer that stays in memory.
   - Progress map: mux 0–50 video / 50–75 audio / 75–95 finalize; MP3 0–40
     fetch / 40–55 decode / 55–95 encode. Runners stop at 95; `saving`/`done`
     covers 96–100.
   - Network failure of a video stream falls back to the next lower height
     (`job.fallback`, at most `MAX_ATTEMPTS = 5` attempts overall).
4. **Save**: [`src/background/download.js`](../src/background/download.js) —
   the `downloads` API with `conflictAction: 'uniquify'`; filename from
   [`src/shared/filename.js`](../src/shared/filename.js)
   (`{title} [{videoId}] {quality}.{ext}`, sanitized, ≤ 180 chars). If a
   cancel lands while the file is being written, `eraseIfComplete` removes the
   orphan (fixed in 0.8.1).
5. **Cancel** (click on a `busy` control / `CANCEL_JOB`): aborts the fetch and,
   in the save window, erases a complete download.
6. **Watchdogs**: 25 s without progress logs `job.stalled` (dev journal).
   A running job without a controller — a *zombie* restored from
   `storage.session` whose pipeline died with the previous page instance — is
   retired after a wider grace (60 s of silence): terminal `error` with code
   `INTERRUPTED`, `job.zombie` in the journal, and the queue pumps on. Without
   this the zombie would hold the only slot forever. The watchdog also starts
   on restore (`loadJobs`), otherwise after an SW restart it never ticks.

State lives in `storage.session` (snapshot key `jobs`), so a page reload or a
sleeping service worker does not lose the job; on boot the queue is restored
and `busy` controls re-attach. Firefox additionally arms `chrome.alarms`
(15 s) while there is work — a running job *or a non-empty queue* — and the
offscreen document closes 10 s after the queue drains
([`src/background/keep-alive.js`](../src/background/keep-alive.js)): the
event page is unloaded on idle and would kill the pipelines, and between two
queued jobs the page must not sleep exactly when the queue asks for the slot.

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
  fetches go from the extension context, which removes CORS. No `<all_urls>`,
  no `cookies`.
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
                  download, mux, mp3, keep-alive; sites.js
src/content/      content entry; sites.js (content adapter registry)
src/diagnostics/  dev journal: index, store, report, redact, throttle, noop*
src/offscreen/    offscreen document (Chrome): mux and mp3 runners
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