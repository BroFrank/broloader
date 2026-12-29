# BroLoader Documentation

> **Status:** current (phase 16, T17.1, 2026-12-29). This page is the index:
> repository layout, the document list and the reading order. All documents
> including `docs/releases/` exist.

BroLoader is a local browser extension (Brave/Chrome and Firefox, Manifest V3)
that adds two pill-shaped dropdowns to the YouTube watch page — video quality
(1080p…240p) and audio (MP3 128/192/320), each labelled with the file size.
Picking an option starts the download immediately. The UI language is Russian
with English as the second locale.

## Repository layout

```
AGENTS.md        working rules for agents and developers (Russian)
TASKS.md         tasks and the work plan (Russian) — the single task source
CHANGELOG.md     Keep a Changelog; release entries go to docs/releases/
build.mjs        esbuild build: dev → dist/chrome + dist/firefox
.github/
  workflows/
    release.yml  tag push → gates, zip archives, GitHub Release
                 (workflow_dispatch dry_run — artifacts only, T7.3)
.opencode/
  commands/
    release.md         /release — мажорный релиз (T7.4)
    release_patch.md   /release_patch — патч-релиз (T7.4)
manifests/       base.json + chrome/firefox overrides (version from package.json)
src/
  background/    app.js — общая проводка; точки входа index.js (release) и
                 index-dev.js (dev, + журнал); jobs (состояния задач), queue
                 (FIFO: один слот, хвост ожидающих), staging (OPFS, ADR-18),
                 stage-host (STAGED_* мост), download, mux/mp3 (раннеры для
                 page-пайплайна), media-source (совместимый MEDIA_* мост),
                 keep-alive; sites.js — реестр фоновых адаптеров
  content/       content script entry (mounts the site content adapter);
                 sites.js — реестр контентных адаптеров
  diagnostics/   dev journal (T4.1): public API (index.js), ring-buffer store,
                 report/storage/env/redact/throttle, constants; noop.js and
                 store-noop.js — no-op версии для release-сборки (T4.2);
                 фасады-реэкспорты: shared/log.js, background/log-store.js
  offscreen/     offscreen document (Chrome): staged save bridge only
                 (OPFS + blob:-URL; no media pipeline)
  popup/         browser action popup: fallback download, donate; release
                 entry popup.js, dev entry popup-dev.js (+ diagnostics)
  shared/        platform, messaging, bytes, filename, i18n, …
  sites/
    index.js     site registry: metadata + pure functions (popup source)
    youtube/     site-specific code:
      background.js  background adapter: resolvePlayer/format options/limits/filename tokens
      content.js     content adapter: init/handleMessage (PLAYER_FETCH, PIPELINE_*, MEDIA_*, CONTENT_PING)/cleanup
      background/    api, formats, picker
      content/       injector, controls, portal, media-streams, pipeline, style.css
      innertube.js   InnerTube client (shared between content and background)
      url.js         video id parsing
  vendor/        mp4box.js, lamejs (bundled, no remote code)
assets/
  logo/b5.png    icon source (512×512 RGBA); icons are generated from it
  qr/            donate QR codes (solana, bitcoin, ethereum) as local SVGs
_locales/{ru,en}/messages.json
icons/           16/32/48/128.png (generated from assets/logo/b5.png by tools/make-icons.mjs)
tools/           preview, measure-dom, firefox-check, firefox-matrix,
                 chromium-final, popup-preview-check, staging-check,
                 opfs-spike (спайк ADR-18), icons, verify-release
                 (release-гас: журнал/DOM/удалённый код/размер),
                 changelog (версия/архив релизов — T7.1),
                 package (zip-архивы dist — T7.2), release (сценарий релиза — T7.2)
test/            node --test unit tests (formats, sizes, filenames, …)
docs/            this documentation (English); releases/ — release archive
                 (README.md — формат, 0.x.md — история 0.1.0–0.8.1 и бэклог,
                 vX.Y.Z.md — заметки релизов)
```

## Documents

- [`architecture.md`](architecture.md) — contexts, message channel, job
  lifecycle, storage, permissions, site boundary, directory scheme.
- [`decisions.md`](decisions.md) — ADRs: platform, media, UI, runtime state
  and the refactor decisions, each linked to its code.
- [`sites/adding-a-site.md`](sites/adding-a-site.md) — the site boundary
  contract: registry entry, background/content adapters, wiring a new site.
- [`logging.md`](logging.md) — the dev-only journal: dev/release split, ring
  buffer, redaction, report, sentinel events.
- [`sites/youtube.md`](sites/youtube.md) — YouTube facts: DOM contract,
  measured modes, portal, InnerTube chain, reference sizes, limits, edge cases.
- [`media/mp4-mux.md`](media/mp4-mux.md) — chunked fetch, mp4box remux,
  faststart, limits, fast path and failure handling.
- [`media/mp3.md`](media/mp3.md) — decodeAudioData + lamejs pipeline,
  normalization, the 2 h limit, sizes.
- [`ui/content-controls.md`](ui/content-controls.md) — the two pills: states,
  keyboard, ARIA, measured modes, portal, pill height, list order.
- [`ui/popup.md`](ui/popup.md) — popup screens: description, sites, fallback
  download, permissions, donate, dev diagnostics.
- [`build.md`](build.md) — dev vs release builds, manifests, entries,
  static files, budget, icons and QR.
- [`testing.md`](testing.md) — unit tests, preview stand, browser checks,
  verify:release, manual scenarios, artifacts.
- [`troubleshooting.md`](troubleshooting.md) — symptoms, known defects
  (UUID filenames), risks, operational notes.
- [`releases/README.md`](releases/README.md) — how releases are recorded: the
  `Unreleased` changelog, the `vX.Y.Z.md` format, the release lifecycle.
- [`releases/0.x.md`](releases/0.x.md) — the condensed history of versions
  0.1.0–0.8.1 and the deviations from the original plan.
- [`releases/v1.0.0.md`](releases/v1.0.0.md) — the notes of the first release.

## Reading order

1. `../AGENTS.md` — hard invariants and rules (Russian).
2. `../TASKS.md` — current tasks (Russian).
3. This file — the index and the repository tree.
4. [`architecture.md`](architecture.md) — how the extension is put together.
5. [`decisions.md`](decisions.md) — why it is put together this way.
6. [`ui/content-controls.md`](ui/content-controls.md) and
   [`ui/popup.md`](ui/popup.md) — the two interfaces.
7. [`build.md`](build.md), [`testing.md`](testing.md),
   [`troubleshooting.md`](troubleshooting.md) — how it is built, checked and
   debugged.