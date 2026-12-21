# Adding a Site

> **Status:** contract reference for the multi-site refactor (phase 2, T2.6;
> refreshed in phase 13, T13.1, and phase 14, T14.2–T14.3 — media transport
> and page-side pipeline).
> English on purpose — all `docs/` are English. Detailed YouTube facts live in
> `docs/sites/youtube.md`.

BroLoader is built around a **site boundary**: the core (background, content
entry, popup) never imports a concrete site. Everything site-specific lives
under `src/sites/<id>/` and reaches the core through three seams:

```
src/sites/index.js            registry: metadata + pure functions (popup, docs, detection)
src/background/sites.js       background adapter registry  → src/sites/<id>/background.js
src/content/sites.js          content adapter registry     → src/sites/<id>/content.js
```

Guarantees enforced by `test/sites.test.js`:

- the registry imports nothing from the DOM or the network — it must be
  importable from any context (popup, tests, docs);
- core files (`content/index.js`, `background/index.js`, `background/jobs.js`,
  `popup/popup.js`) contain no direct `sites/<id>/…` imports;
- every `available` site in the registry has both adapters;
- every `matches` pattern of a site resolves back to that site via
  `getSiteForUrl`, and every manifest `content_scripts` match lands on a page
  the registry recognizes.

## 1. Registry entry — `src/sites/index.js`

```js
{
  id: 'youtube',            // stable lowercase id; goes into messages as `siteId`
  name: 'YouTube',          // display name (popup, docs)
  status: 'available',      // 'available' | 'planned' | 'disabled' (SITE_STATUS)
  matches: [                // Chrome match patterns, same syntax as content_scripts
    '*://*.youtube.com/*',  //   used for site detection (getSiteForUrl),
  ],                        //   ports are ignored on purpose
  parsePage(url) {          // url → media id | null
    return parseVideoId(url);
  },
}
```

Rules:

- `parsePage` must be **pure and cheap** — it runs on every content boot and
  every popup open. It returns the site's media identifier (for YouTube this is
  the `videoId`; the field keeps the `videoId` name for message compatibility,
  renaming to `mediaId` is deferred until a second site exists) or `null` for
  pages the site does not handle (homepage, Shorts, other sites).
- Statuses: `available` — works end to end (requires both adapters);
  `planned` — listed in the popup, no adapters yet; `disabled` — hidden.
- The popup reads only this registry; adapters never leak into it.

## 2. Background adapter — `src/sites/<id>/background.js`

The set of functions `jobs.js` calls through `getBackgroundSite(siteId)`.
YouTube's contract (T2.2):

| Function | Purpose |
|---|---|
| `resolvePlayer(videoId, { force, tabId })` | Resolve the player/formats (YouTube: InnerTube chain, via content script or cache) |
| `buildFormatOptions(player)` | Downloadable options: `{ video: [...], audio: [...] }` sorted high quality first |
| `findOption(options, id)` | Option lookup by id |
| `pickLowerVideoOption(options, current)` | Next smaller video option for network fallback |
| `isTooBig(bytes, kind)` | File-size limit gate: video 2 GiB, audio 1 GiB on YouTube |
| `isMp3TooLong(durationSec)` | MP3 duration limit gate (2 h) |
| `describeFormats(player)` | Human-readable format summary (logs/report) |
| `publicOptions(options)` | Strip media URLs before options go to a content script |
| `defaultAudioId()` | Default audio option id (`mp3_192` — not the first list item) |
| `filenameTokens(job)` | `{ title, videoId, quality, ext }` tokens for `buildFilename` |

Rules:

- No DOM imports (`content/*`) — the background has no `document`.
- Site internals (api, formats, picker) stay under `src/sites/<id>/background/`;
  the adapter is the only face `jobs.js` sees.
- An unknown `siteId` yields an `UNKNOWN` error in `jobs.js` (`siteFor` helper).

## 3. Content adapter — `src/sites/<id>/content.js`

What `content/index.js` runs through `getContentSite(siteId)`:

| Function | Purpose |
|---|---|
| `init()` | Mount the site UI (YouTube: injector + portal; SPA subscriptions live inside) |
| `handleMessage(message)` | Reply to messages addressed to the page (`PLAYER_FETCH`, `PIPELINE_RUN` / `PIPELINE_CANCEL`, compatibility `MEDIA_OPEN` / `MEDIA_CHUNK` / `MEDIA_ABORT`, `CONTENT_PING`); unknown type → `null` |
| `cleanup()` | Full teardown: block, controls, portal, polling, observers |

Rules:

- No background module imports (`background/*`, log store).
- **Media pipeline and transport live here too** (ADR-19, T14.2–T14.3): the
  background sends `PIPELINE_RUN` / `PIPELINE_CANCEL` to the tab and receives
  `PIPELINE_PROGRESS` / `PIPELINE_DONE` / `PIPELINE_FAILED`; the site's content
  side runs `runFetch`/`runMux`/`runMp3` in the page context and fetches
  `googlevideo` directly (YouTube: `content/pipeline.js` over
  `background/mux.js`/`mp3.js` and `shared/fetch-file.js`). Staged writes use
  the core `STAGED_*` bridge (`background/stage-host.js`; host = Chrome
  offscreen or Firefox background page). The compatibility bridge
  `background/media-source.js` still speaks `MEDIA_OPEN` / `MEDIA_CHUNK` /
  `MEDIA_ABORT`, and the site's `content/media-streams.js` owns that stream
  registry. A new site routes its own media messages through its
  `handleMessage`; the core never learns which site answers.
- Injection is idempotent; the entry (`content/index.js`) decides *whether* to
  run the adapter (site matched by `location.href`), the adapter decides *how*.
- `siteId` is carried on every message to the background; the default is
  `'youtube'` (`DEFAULT_SITE_ID` in `shared/constants.js`) for older sessions.

## 4. Where to wire a new site

1. **Registry** — add an entry to `SITES` in `src/sites/index.js`
   (`id`, `name`, `status`, `matches`, `parsePage`). Status `planned` is fine
   before the adapters exist.
2. **Manifests** — extend `content_scripts[].matches` in `manifests/base.json`
   with the site's injection patterns, and `host_permissions` if the site
   needs cross-origin media fetches. Keep manifest matches a subset of the
   registry `matches` (a test fails otherwise).
3. **Background adapter** — create `src/sites/<id>/background.js` implementing
   the contract above; register it in `src/background/sites.js`.
4. **Content adapter** — create `src/sites/<id>/content.js`
   (`init`/`handleMessage`/`cleanup`); register it in `src/content/sites.js`.
5. **Site code** — everything else goes under `src/sites/<id>/` only. Core
   files must not grow `if (siteId === …)` branches for site specifics.
6. **Tests** — extend `test/sites.test.js` if the contract changes; add
   `test/site-<id>.test.js` for the adapter's behavior and boundaries.
7. **Docs** — add `docs/sites/<id>.md` with the site's facts (DOM contract,
   network, sizes, limits — see [`youtube.md`](youtube.md) for the pattern)
   and tick the file in the `docs/README.md` table. The popup needs **no
   wiring**: it reads the site list from the registry alone.

## 5. Message compatibility note

Messages keep the `videoId` field name for now — it is the generic media
identifier, not a YouTube one. Renaming to `mediaId` is a separate task due
when the second site actually lands (see `TASKS.md`).