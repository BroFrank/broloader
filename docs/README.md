# BroLoader Documentation

> **Status:** current (phase 6, T6.2, 2026-12-15). This page is the index:
> repository layout, the document list and the reading order. The detailed
> documents are completed in phase 6 (T6.3, see `../TASKS.md`); entries
> marked *planned* do not exist yet.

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
  background/    app.js — общая проводка; точки входа index.js (release) и
                 index-dev.js (dev, + журнал); jobs, download, mux, mp3,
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
  faststart, limits, fast path and fallbacks.
- [`media/mp3.md`](media/mp3.md) — decodeAudioData + lamejs pipeline,
  normalization, the 2 h limit, sizes.

## Planned documents (phase 6)

| File | Content |
|---|---|
| `docs/architecture.md` | ✅ exists — see above |
| `docs/decisions.md` | ✅ exists — see above |
| `docs/sites/youtube.md` | ✅ exists — see above |
| `docs/sites/adding-a-site.md` | ✅ exists — see above |
| `docs/media/mp4-mux.md` | ✅ exists — see above |
| `docs/media/mp3.md` | ✅ exists — see above |
| `docs/ui/content-controls.md` | Control states, keyboard, ARIA, modes, portal |
| `docs/ui/popup.md` | Popup screens, fallback download, diagnostics |
| `docs/build.md` | build vs build:release, manifests, static files, budget, icons |
| `docs/logging.md` | ✅ exists — see above |
| `docs/testing.md` | Unit tests, preview, browser checks, verify:release, manual cases |
| `docs/troubleshooting.md` | Known risks and defects |
| `docs/releases/` | Version history and release notes |

## Reading order

1. `../AGENTS.md` — hard invariants and rules (Russian).
2. `../TASKS.md` — current tasks (Russian).
3. This file — the index and the repository tree.
4. [`architecture.md`](architecture.md) — how the extension is put together.
5. [`decisions.md`](decisions.md) — why it is put together this way.
6. Site, media, UI, build, testing documents as they land in phase 6.