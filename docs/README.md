# BroLoader Documentation

> **Status: stub.** The full documentation index is built in phase 6 of the
> refactor (see `TASKS.md`, T6.1–T6.3). This page only fixes the repository
> layout so code and docs stop drifting apart. It will be expanded and
> completed later.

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
manifests/       base.json + chrome/firefox overrides (version from package.json)
src/
  background/    service worker / background page: jobs, download, mux, mp3,
                 keep-alive; sites.js — реестр фоновых адаптеров
  content/       content script entry (mounts the site content adapter);
                 sites.js — реестр контентных адаптеров
  diagnostics/   dev journal (T4.1): public API (index.js), ring-buffer store,
                 report/storage/env/redact/throttle, constants; noop.js and
                 store-noop.js — no-op версии для release-сборки (T4.2);
                 фасады-реэкспорты: shared/log.js, background/log-store.js
  offscreen/     offscreen document (Chrome): MP3 encoding, MP4 muxing
  popup/         browser action popup: fallback download, donate; release
                 entry popup.js, dev entry popup-dev.js (+ diagnostics)
  shared/        platform, messaging, bytes, filename, i18n, …
  sites/
    index.js     site registry: metadata + pure functions (popup source)
    youtube/     site-specific code:
      background.js  background adapter: resolvePlayer/format options/limits/filename tokens
      content.js     content adapter: init/handleMessage (PLAYER_FETCH, CONTENT_PING)/cleanup
      background/    api, formats, picker
      content/       injector, controls, portal, style.css
      innertube.js   InnerTube client (shared between content and background)
      url.js         video id parsing
  vendor/        mp4box.js, lamejs (bundled, no remote code)
assets/
  logo/b2.png    icon source (512×512 RGBA); icons are generated from it
  qr/            donate QR codes (solana, bitcoin, ethereum) as local SVGs
_locales/{ru,en}/messages.json
icons/           16/32/48/128.png (generated from assets/logo/b2.png by tools/make-icons.mjs)
tools/           preview, measure-dom, firefox-check, chromium-final, icons,
                 verify-release (release-гас: журнал/DOM/удалённый код/размер)
test/            node --test unit tests (formats, sizes, filenames, …)
docs/            this documentation (English); will grow in phase 6.
                 docs/screenshots/ is temporary — removed in T6.5.
PLAN.md          history of the old plan; removed in phase 6 (T6.5)
```

## Documents

- [`sites/adding-a-site.md`](sites/adding-a-site.md) — the site boundary
  contract: registry entry, background/content adapters, wiring a new site.
- [`logging.md`](logging.md) — the dev-only journal: dev/release split, ring
  buffer, redaction, report, sentinel events.

## Planned documents (phase 6)

| File | Content |
|---|---|
| `docs/architecture.md` | Extension contexts, message flow, job lifecycle, storage, permissions, site adapter, directory scheme |
| `docs/decisions.md` | ADRs: past decisions and the ones made in this refactor |
| `docs/sites/youtube.md` | DOM contract, measured modes, portal, InnerTube clients, sizes, limits |
| `docs/sites/adding-a-site.md` | ✅ exists — see above |
| `docs/media/mp4-mux.md` | mp4box, faststart, 1 MiB chunks, 600 MB limit, fallback |
| `docs/media/mp3.md` | decodeAudioData + lamejs, 44.1 kHz stereo, limits |
| `docs/ui/content-controls.md` | Control states, keyboard, ARIA, modes, portal |
| `docs/ui/popup.md` | Popup screens, fallback download, diagnostics |
| `docs/build.md` | build vs build:release, manifests, static files, budget, icons |
| `docs/logging.md` | ✅ exists — see above |
| `docs/testing.md` | Unit tests, preview, browser checks, verify:release, manual cases |
| `docs/troubleshooting.md` | Known risks and defects |
| `docs/releases/` | Version history and release notes |

## Reading order

1. `../AGENTS.md` — hard invariants and rules.
2. `../TASKS.md` — current tasks.
3. This file (after phase 6) — the full index above.