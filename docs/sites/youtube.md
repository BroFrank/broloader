# YouTube — Site Facts

> **Status:** current (phase 16, T17.1, 2026-12-29). Everything here was verified
> against the live site (reference video `dcKxYScvUsU`, November 2026) and the
> code on `main`. The condensed Russian version lives in
> `AGENTS.md` §7–§9; the code is the source of truth.

Everything YouTube-specific lives under `src/sites/youtube/`; the boundary
contract is in [`adding-a-site.md`](adding-a-site.md). This page collects the
facts that are easy to lose: the DOM contract, the measured layout modes, the
portal, the InnerTube client chain, reference sizes and the limits.

## 1. URL parsing — `url.js`

`parseVideoId(href)` accepts:

- `youtube.com/watch?v=<id>` and `music.youtube.com/watch?v=<id>`;
- `youtube.com/live/<id>`;
- `localhost` / `127.0.0.1` `/watch` — the preview stand (`tools/preview.js`).

An id is `[A-Za-z0-9_-]{11}`. **Shorts are not supported** (MVP decision):
`/shorts/…` returns `null` and the page is silently ignored — the injector
polling never starts without a videoId, so Shorts pages stay clean.

## 2. DOM contract (verified on a live watch page)

```
ytd-watch-metadata                       (or yt-watch-metadata)
└── #top-row
    └── ytd-menu-renderer.style-scope.ytd-watch-metadata
        flex · justify-content:flex-end · flex-wrap:wrap · overflow:hidden auto
        ├── #top-level-buttons-computed   ← 👍/👎 + share + save
        ├── #flexible-item-buttons        (…)
        ├── yt-icon-button#button         (hidden menu trigger)
        └── yt-button-shape               (…)
```

Injection rules (AGENTS.md §7):

- Anchor: `#top-level-buttons-computed` → `parentElement`, checked to be a
  `ytd-menu-renderer`; fallbacks `#actions-inner`, then `#actions`; nothing
  found → quiet exit plus a `ui.anchor_missing` journal event.
- **Visibility matters.** On the home page and channel pages
  `ytd-watch-metadata` exists as a hidden template whose `#actions-inner` has
  height 0; mounting there left the controls invisible. An anchor (or fallback)
  counts as valid only when its bounding rect has height > 0
  (`injector.js` `isVisible`).
- Our block `#broloader-actions` is the **first child** of the container —
  left of `#top-level-buttons-computed` — with `order: -1`,
  `margin-right: 8px`, `flex: 0 0 auto`. Never `margin-right: auto` (a hole
  up to the like buttons on wide screens).
- Idempotent: an existing block is never recreated; removal happens only on
  `yt-navigate-start` / `pagehide` (the same events abort active page
  pipelines, T14.5). Recalculation runs on `yt-navigate-finish`,
  `yt-page-data-updated`, `yt-player-updated`, debounced `resize`,
  `MutationObserver` on `document.body` and `ResizeObserver` on the anchor and
  `#top-level-buttons-computed` (the buttons resize once icons/counters load).
- If the block ends up on a worse anchor (a fallback instead of the primary),
  it is moved to the better one (`action: 'moved'`); polling stays alive until
  the block sits on the primary anchor.

## 3. Layout modes — measured, never hard-coded

The free space left of the like buttons **varies wildly on the same video**:
298 px and 394 px in two measurements at a 1440 px window, 139 px at 878 px.
Hard width thresholds are therefore impossible — the mode is chosen by a
self-measurement loop that steps modes down until the block fits
(AGENTS.md §7):

```js
free = topLevelRect.left - containerRect.left;
margin = parseFloat(getComputedStyle(actionsEl).marginRight) || 0;
for (mode of ['full', 'compact']) {
  applyMode(mode);
  if (free - actionsEl.scrollWidth - margin >= 12) return mode;
}
return 'hidden';
```

Measured block widths (two controls + 8 px gap, 20 px icons, 500/14 font):

| Mode | Visible content | Block width |
|---|---|---|
| `full` | icon + «· 118 МБ» + chevron | ≈ 260 px (video 128, audio 125) |
| `compact` | icon + chevron | ≈ 112 px (52 + 52 + 8) |
| `hidden` | nothing on the page; popup only | — |

The 12 px slack is mandatory and includes `margin-right: 8px`: with no slack,
`flex-wrap` wraps the whole action row — that is the "broken layout" case. The
pill height is **synced to the like buttons** (`syncPillHeight`, measured 40 px
on a live page, not the old hard-coded 36) and written to
`--broloader-pill-height`. The container must not grow above 60 px.

**Vertical alignment (T16.1).** On the live 2026 page `ytd-menu-renderer` has
8 px padding and its flex line is 48 px tall: `#top-level-buttons-computed`
carries `margin-bottom: 8px` on top of the 40 px buttons. An auto-height flex
item with default `align-self` stretches to 48 px, so pills centred inside it
dropped 4 px below the like buttons. `#broloader-actions` sets
`align-self: flex-start`, placing the block on the same top edge as
`#top-level-buttons-computed`. The DOM contract checks height, top, bottom and
center against the action buttons, each within ±1 px.

In `busy`/`done`/`error` the size label is replaced by the status, and in
`compact` even the icon/chevron are dropped so the status fits in 112 px. The
picked quality is never shown on a closed control — it saves width and the
list reopens on click.

## 4. Portal — required, not cosmetic

`ytd-menu-renderer` has `overflow: hidden auto` (verified: the element exists
in the DOM with correct coordinates but renders outside the visible area). A
list nested in the control is **clipped and invisible**, so the open list is
rendered as a portal:

- `#broloader-portal` (`div`, `role="listbox"`) appended to `document.body`;
- `position: fixed`, top-most `z-index`, opaque `--yt-spec-menu-background`;
- coordinates from `trigger.getBoundingClientRect()`: below the trigger, above
  it when there is no room, clamped horizontally to the viewport;
- recomputed on capture-phase `scroll` and `resize`; closed on outside click
  and `Esc`; removed together with the controls on page exit.

## 5. InnerTube client chain

The web page's `ytInitialPlayerResponse` carries `adaptiveFormats` **without
`url`** (SABR) — parsing the page is pointless. The working path is
InnerTube `POST https://www.youtube.com/youtubei/v1/player?key=…&prettyPrint=false`
with `credentials: 'omit'`.

**The request runs in the page context, not in the worker**: a direct request
from the service worker (different origin) gets 403 "Sorry…". The background
sends `PLAYER_FETCH` to the watch tab; the content script runs the chain in
`src/sites/youtube/innertube.js` and returns the raw response.

| Client | Status | Formats with direct URLs | Range on re-request |
|---|---|---|---|
| `VISIONOS` 1.02 | OK (**needs `visitorData`**) | 27 (1080p `avc1`, 720p, 480p, 360p, 240p, muxed, audio 140) | `206` on any range |
| `IOS` 21.26.4 | OK | 19 | `206` |
| `ANDROID` 20.10.38 | OK | 30 (incl. muxed itag 18, up to 2160p) | **403** on repeated ranges |
| `ANDROID_VR`, `TVHTML5_SIMPLY_EMBEDDED_PLAYER` | `LOGIN_REQUIRED` / `ERROR` | 0 | — |

Chain: `VISIONOS → IOS → ANDROID`, first success cached.

- `visitorData` and `INNERTUBE_API_KEY` are scraped from `ytcfg` on
  `https://www.youtube.com/` (`credentials: 'omit'`, two regexes over the HTML,
  cache 10 min). No cookies are used — the token is bound to the IP, not a
  session. Without `visitorData` the VISIONOS step is skipped (it would
  predictably answer `LOGIN_REQUIRED`). A public web key is the fallback when
  the page exposes none.
- Request body: `context.client`, `videoId`, `contentCheckOk: true`,
  `racyCheckOk: true` (plus `visitorData` when present). Per-client request
  timeout: 8 s; the background allows the page 45 s for the whole chain.
- VISIONOS headers: `X-YouTube-Client-Name: 101`,
  `X-YouTube-Client-Version: 1.02`, `X-Goog-Visitor-Id: <visitorData>`,
  `X-Goog-Api-Format-Version: 2`. `User-Agent`/`Origin` are ignored by the
  browser and are not needed.
- A response with `playabilityStatus !== 'OK'`, no direct URLs, or
  `videoDetails.isLive` fails the step with `LOGIN_REQUIRED` / `UNPLAYABLE`
  and the chain moves on. If the whole chain fails, the error is aggregated
  (`details.failures` lists every client and code) and **negative-cached for
  3 min** — repeated identical `LOGIN_REQUIRED` used to re-run the full chain
  4 times in 22 s.
- The successful player is cached 10 min (memory, then `storage.session` key
  `player:<videoId>`). `force` (used for the re-resolve after 403/410) skips
  both caches.

**Muxed top-up.** VISIONOS stopped returning muxed itag 18, which killed the
"one file, no mux" fast path. If the winning client returned no muxed stream,
`topUpMuxed` asks the next client in the chain (`requireDirect: false`, an
answer without adaptive URLs still counts) and merges its muxed formats in.
ANDROID formats are flagged `noRange: true` — their URLs serve exactly one
request without Range, so a muxed top-up from ANDROID is fetched in a single
whole-stream request.

Media URLs are never modified. Range chunks are fetched in the content script
at the page origin (ADR-19, T14.3; `credentials: 'omit'`, URL unchanged),
where the page pipeline runs; `host_permissions` stays in the manifest as a
safety net. See [`../media/mp4-mux.md`](../media/mp4-mux.md) for chunking and
retries.

## 6. What the picker builds — `picker.js`

Video (only MP4, 240p–1080p, one option per height, `avc1` preferred over
`av01`):

- Video stream: `video/mp4` with `avc1`, else `av01`; the highest available ≤ 1080.
- Audio stream for the mux: `audio/mp4` `mp4a` (itag 140, AAC 128k). No AAC →
  no split options at all, only muxed ones.
- Muxed itag 18 (360p) **wins its height**: no muxing, lower risk. If muxed is
  missing entirely, it is topped up from another client (§5).
- Size = `video.contentLength + audio.contentLength` (muxing does not change
  the size), else `bitrate × approxDurationMs / 8`.
- Options are built from the response, never from constants: an unavailable
  height simply has no item. Items over the limits are marked `tooBig` /
  `tooLong` but not hidden (dimmed in the list).

Audio (MP3 128/192/320, list high→low; default `mp3_192`):

- Source: itag 140 (`mp4`/`mp4a`), fallback 251 (`webm`/`opus`).
- Size = `bitrateKbps × durationSec / 8` (the MP3 is re-encoded, so the size
  is computed from the target bitrate, not from the source).

## 7. Reference sizes (acceptance baseline)

Video `dcKxYScvUsU`, 234.2 s. Muxing does not re-encode → size = video +
audio (itag 140: 3 791 401 B).

| Item | Computation | Label |
|---|---|---|
| 1080p (itag 137) | 119 550 750 + 3 791 401 = 123 342 151 B | **118 МБ** |
| 720p (itag 136) | 50 437 025 + 3 791 401 | **52 МБ** |
| 480p (itag 135) | 30 586 155 + 3 791 401 | **33 МБ** |
| 360p (muxed itag 18) | 721 981 bit/s × 234.2 / 8 | **20 МБ** |
| 240p (itag 133) | 6 868 906 + 3 791 401 | **10 МБ** |
| MP3 128 / 192 / 320 | kbps × 234.2 s / 8 | **3,6 / 5,4 / 8,9 МБ** |

Formatting: base 1024, one decimal, `Intl.NumberFormat('ru-RU')`, suffix
«МБ» (`shared/bytes.js`). Downloads are checked against these labels ±3 %.

## 8. Limits and failure behaviour

| Limit | Value | Where |
|---|---|---|
| Max file size | video 2.5 GiB, audio 1.5 GiB (`TOO_BIG`) | `MAX_VIDEO_BYTES` / `MAX_AUDIO_BYTES`, `shared/constants.js`; `isTooBig(bytes, kind)` per site; items are flagged `tooBig` and annotated «больше 2,5 ГБ» / «больше 1,5 ГБ» (`itemTooBigVideo` / `itemTooBigAudio`), the job refuses with the per-kind limit message |
| Max MP3 duration | 2 h (`TOO_LONG`) | `MAX_MP3_DURATION_SEC`; the decoded stream lives in page memory (≈ 0.34 МБ/s stereo float32, ≈ 2.5 ГБ peak — longer exhausts the tab). Flagged `tooLong`; re-checked inside `runMp3` as a second gate |
| Concurrent jobs | 1 (`TOO_MANY_JOBS` past `MAX_QUEUED_JOBS` queued) | `MAX_RUNNING_JOBS`, `background/queue.js` — one job at a time, the rest queue FIFO |
| Chunk attempts | 8, timeout 15 s per attempt | `shared/fetch-file.js` — retries only the current chunk; exhaustion surfaces `NETWORK`/`TIMEOUT` with `offset`/`end`/`attempt`/`phase`/`status` |

- Media URL expired (`FORBIDDEN` = 403/410): **one fresh re-resolve**
  (`retryPlan` → `force: true`) and continue the same selected `optionId`;
  if that format vanishes, the job fails with `NO_FORMATS`/`UNPLAYABLE` rather
  than substituting a lower quality.
- Network failure of a stream (`NETWORK`/`TIMEOUT`) after the chunk retries is
  an error — the job never downgrades the selected video height or MP3
  bitrate/source silently.

## 9. Edge cases

| Case | Behaviour |
|---|---|
| Live stream | `/live/<id>` parses, but InnerTube `videoDetails.isLive` → `UNPLAYABLE` ("live does not download") |
| Private / age-gated / region-locked | `LOGIN_REQUIRED` or `AGE_VERIFICATION_REQUIRED` from `playabilityStatus` → `LOGIN_REQUIRED`; the control shows the reason and the list reopens for a retry |
| Video without audio | no `mp4a`/`opus` source → audio list empty → control `unavailable` ("no audio in this video"), popup shows the same status line |
| Shorts | URL not parsed → page ignored (§1) |
| `music.youtube.com` | parsed and treated as YouTube (media comes from the same InnerTube response) |
| Hidden anchor (home/channels) | anchor rejected by the visibility check; polling stays quiet, no false `ui.retry_exhausted` |

## Related

- [`adding-a-site.md`](adding-a-site.md) — the site boundary contract.
- [`../media/mp4-mux.md`](../media/mp4-mux.md) — chunked fetch, mp4box, faststart, retries.
- [`../media/mp3.md`](../media/mp3.md) — transcode pipeline and limits.
- [`../architecture.md`](../architecture.md) — where these pieces execute.
- `AGENTS.md` §7–§9 (Russian) — the same facts as hard rules.