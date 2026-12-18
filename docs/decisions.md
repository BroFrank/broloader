# Decisions (ADRs)

> **Status:** current (phase 13, T13.1, 2026-12-18). ADR-1…ADR-9 are carried
> over from the original plan (its architecture section, removed; updated where
> later work superseded details);
> ADR-10…ADR-17 record the decisions made in the multi-site refactor, in the
> order they appear below; ADR-18 records the phase-9 decision on disk
> staging. Each entry links to the code that implements it.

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
`ANDROID` answers 403 on repeated requests, so it is the last resort. Media
requests are made from the extension context (host permissions remove CORS).
Note: the original plan's wording was "`ANDROID`→`IOS`"; the chain and its
order were revised during implementation and live-verification.

Code: [`src/sites/youtube/innertube.js`](../src/sites/youtube/innertube.js),
[`src/sites/youtube/background/api.js`](../src/sites/youtube/background/api.js).

### ADR-5. MP4 muxing with mp4box.js, no re-encoding

H.264 + AAC streams concatenate into a valid MP4 without transcoding —
1080p at a sane package size. mp4box.js (~1 MB local vendor) writes a
faststart `moov`; Range chunks of 1 MiB keep memory under control and go
straight to the staged file (ADR-18); 2 GiB video file limit with a fallback to
muxed itag 18 (360p) when the split path fails.
ffmpeg.wasm was rejected (+31 MiB, CSP, memory).

Code: [`src/background/mux.js`](../src/background/mux.js),
[`src/vendor/`](../src/vendor).

### ADR-6. MP3 via lamejs in offscreen, not ffmpeg.wasm

YouTube has no MP3 (AAC itag 140, Opus 251), so MP3 is transcoded on the
client: `decodeAudioData` (the browser decodes AAC/Opus) → lamejs → the staged
file (ADR-18), resampled to 44.1 kHz stereo. ~150 KiB instead of +31 MiB, no
wasm/CSP.
The work runs offscreen (Chrome) / background page (Firefox) — never on the
main thread. Limits: 2 h (decodeAudioData memory), `TOO_LONG` check before
fetching.

Code: [`src/background/mp3.js`](../src/background/mp3.js),
[`src/vendor/lamejs/`](../src/vendor/lamejs).

### ADR-9. `downloads` API for saving

Progress, cancellation, name uniquification (`conflictAction: 'uniquify'`)
and the browser's own download folder come for free; `saveFile` +
`eraseIfComplete` handle the cancel-in-save-window orphan.

Code: [`src/background/download.js`](../src/background/download.js).

### ADR-18 (phase 9). Intermediate files go to OPFS, not memory

The video pipeline holds the whole file in memory (1 MiB chunk `parts` plus
mp4box batches), and the raised limits (video 2 GiB, audio 1 GiB, phase 10)
leave no room for that. The T9.2 spike verified OPFS in the real contexts of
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
environment-dependent
(measured on this machine: Brave 2 GiB, Chromium ~10 GiB, Firefox ~1.6 GiB);
on some machines they sit below the 2 GiB video cap, so `QuotaExceededError`
and OPFS failures must surface as clear job errors (T9.3) rather than a
silent fallback. No second backend: OPFS was present in both browsers.

Code: [`tools/opfs-spike.mjs`](../tools/opfs-spike.mjs) (the spike, T9.2);
implementation — T9.3–T9.6.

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
(`syncPillHeight`, `--broloader-pill-height`, T2.7). Selecting an item starts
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