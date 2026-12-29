# Build

> **Status:** current (phase 16, T17.1, 2026-12-29). Code: `build.mjs`,
> `manifests/`, `tools/make-icons.mjs`, `tools/make-qr.mjs`, `tools/package.mjs`,
> `tools/release.mjs`. The rules are `AGENTS.md` §2–§3; the code is the source
> of truth.

One codebase, two generated manifests, two build modes. Vanilla ES2022 +
JSDoc, bundled by esbuild into IIFE (Firefox `background.scripts` cannot do
ESM). Node ≥ 20.

## 1. Commands

| Command | What it does |
|---|---|
| `npm run build` | dev build → `dist/chrome` + `dist/firefox`, journal and diagnostics in |
| `npm run build:release` | release build (`--release`), journal aliased to no-ops |
| `npm run dev` | `build --watch` (inline sourcemaps) |
| `npm run lint:firefox` | `web-ext lint -s dist/firefox` |
| `npm run verify:release` | release gate (`tools/verify-release.mjs`) |
| `npm run release` | release scenario (`tools/release.mjs --major`): gates, version, tag, GitHub Release |
| `npm run release:patch` | the same, patch bump (`--patch`) |
| `npm run release:dry` | dry run: checks and gates for real, plan printed, nothing written or pushed |
| `npm run test` | `node --test` unit tests |
| `npm run preview` | local stand (`tools/preview.js`, port 8923) |
| `npm run icons` | regenerate `icons/*.png` from `assets/logo/b5.png` |
| `npm run qr` | regenerate `assets/qr/*.svg` from the wallet addresses |

`dist/` is a build artifact only — never edit it by hand, never commit it.

## 2. Manifests

`manifests/base.json` + per-browser overrides, merged by `mergeManifest`
(arrays merged without duplicates, objects deep-merged); the version comes
from `package.json` at build time. Manifest V3 only:

- `manifests/chrome.json` — `background.service_worker`;
- `manifests/firefox.json` — `background.scripts` (Firefox does not support
  service workers, bug 1573659) + `browser_specific_settings.gecko` (`id`,
  `strict_min_version`, `data_collection_permissions`).

The build validates each manifest: Firefox must not have a service worker, at
least one background kind must exist, and every file the manifest references
(icons, popup, background, content scripts) must exist in `dist/` — missing
files would only surface at extension load time.

Permissions: `storage`, `downloads`, `clipboardWrite`; Chrome adds `offscreen`
(save bridge), Firefox adds `alarms` (keep-alive). Host permissions
`*://*.youtube.com/*`, `*://*.googlevideo.com/*`; CSP `script-src 'self'`.
No `cookies`, no `<all_urls>`, no remote code (`AGENTS.md` §5).

## 3. Entries and the dev/release split

| Bundle | dev (`npm run build`) | release (`npm run build:release`) |
|---|---|---|
| `background` | `src/background/index-dev.js` (app + journal) | `src/background/index.js` (app only) |
| `popup` | `src/popup/popup-dev.js` (popup + diagnostics) | `src/popup/popup.js` |
| `content` | `src/content/index.js` | the same |
| `offscreen` | `src/offscreen/offscreen.js` | the same |

In the release build three more mechanisms strip the journal (T4.2–T4.4):

1. **Alias plugin** — `src/shared/log.js` → `src/diagnostics/noop.js`,
   `src/background/log-store.js` → `src/diagnostics/store-noop.js`. Matching is
   by the resolved module path, not the import signature (consumers spell it
   differently).
2. **`__BROLOADER_DEV__`** — `define: true/false`, for explicit checks.
3. **Locales plugin** — the release copy of `_locales` drops the 26
   diagnostics-only keys (104 → 78), and the tables inlined into bundles
   (`shared/i18n.js` imports the JSON directly) are filtered by the same
   `filterDiagnosticKeys` — otherwise the strings would survive through the
   inlined JSON. Ru/en parity holds before and after the filter.

`npm run verify:release` checks the result (forbidden strings, DOM hacks,
remote code, size < 2 MiB, manifest sanity); `--mode dev` requires the log
strings to be **present**, proving the aliases actually cut something.

## 4. Static files and locales

`STATIC_FILES` is copied as-is: `popup.html`, `popup.css`, `offscreen.html`,
`src/sites/youtube/content/style.css` → `content.css`, `icons/`, `qr/`.
`_locales/{ru,en}/messages.json` is written separately (the release filter
above).

## 5. Package budget

The budget is **< 2 MiB per browser** (checked by `verify:release` as
`du -sb`-style file sum). Current: ≈ 1.84 MiB release, ≈ 1.95 MiB dev. The
heavy parts are `mp4box.js` and `lamejs` (vendored under `src/vendor/`); new
heavy dependencies require a discussion first (`AGENTS.md` §3). Dev-only
dependencies (`esbuild`, `sharp`, `qrcode`, `web-ext`, `mp4box` for tests)
never reach the bundle.

## 6. Icons and QR

- `assets/logo/b5.png` (512×512 RGBA) is the single icon source.
  `npm run icons` (`tools/make-icons.mjs`, dev dependency `sharp`) resizes it
  with lanczos3 into `icons/16|32|48|128.png`, transparency preserved. The
  old analytic renderer is gone (T5.2); `sharp` is dev-only.
- `npm run qr` (`tools/make-qr.mjs`, dev dependency `qrcode`) generates
  `assets/qr/{solana,bitcoin,ethereum}.svg` from the addresses in
  `src/shared/wallets.js` — 240×240, quiet zone 2 modules, ECC M, paths only
  (no `href`/`image`/`script`/`url()`), no external services. The popup shows
  them as plain `<img>`.

## 7. Installation

- Brave/Chrome: `brave://extensions` → Developer mode → Load unpacked →
  `dist/chrome`.
- Firefox: `about:debugging#/runtime/this-firefox` → Load Temporary Add-on →
  `dist/firefox/manifest.json`.