# Popup

> **Status:** current (phase 16, T17.1, 2026-12-29; limits T15.2). Code: `src/popup/`
> (`popup.html`, `popup.js` release entry, `popup-dev.js` dev entry,
> `donate.js`, `diagnostics.js`, `popup.css`). The Russian summary is the
> popup block of `TASKS.md` phase 3; the code is the source of truth.

The popup is the project's showcase: a description, the list of supported
sites, a fallback download (the path for the `hidden` layout mode when the
YouTube header has no room), host-permission handling, the donate screen and
the version. YouTube settings were removed in phase 3 (T3.4): the UI language
comes from the browser, the filename template is the default, the last chosen
quality survives as an internal preference only.

## 1. Structure (`popup.html`)

Two screens; the donate screen replaces the main one entirely:

```
main.popup
├── #screen-main                       main screen
│   ├── header: logo (icons/48.png) + extName
│   ├── p.popup__description           popupDescription
│   ├── section: site list (#site-list, rendered from SITES)
│   ├── section#downloads (hidden unless a supported page)   fallback download
│   ├── section#permissions (hidden unless permissions missing)
│   ├── p#page-status (role=status)    «не страница просмотра» and friends
│   ├── button#donate                  «Поддержать проект»
│   ├── div#diagnostics-slot           filled by the dev entry only
│   ├── dl: version
│   └── p.popup__disclaimer
└── section#donate-screen (hidden)     donate screen
    ├── button#donate-back (aria-label)
    ├── h2 popupDonate
    ├── ul#wallet-list
    └── p#donate-status (role=status)
```

Rules: no `innerHTML` anywhere (Trusted Types); every static text lives in
`_locales` as `data-i18n` / `data-i18n-aria` keys; language is the browser UI
language only (`getUiLanguage()`), rendered once at open.

## 2. Site list and fallback download

- The site list renders from the registry `SITES` (`src/sites/index.js`) — the
  single source for both the popup and the docs. Each entry: name + localized
  status (`siteStatusAvailable` / `Planned` / `Disabled`). The popup knows
  nothing about YouTube directly; the page's site and media id are resolved by
  `detectSite(url)` (`getSiteForUrl` + `site.parsePage`), exported for the dev
  entry.
- The fallback section appears only on a supported page with a media id. The
  two native `<select>`s are filled from `GET_FORMATS` (background), options
  are `<label> · size`; over-limit options are visible but disabled with their
  own note («больше 2,5 ГБ» / «больше 1,5 ГБ», or «длиннее 2 ч» for MP3).
  Choosing an option sends `START_JOB` (with `siteId`) and starts the
  download; `JOB_PROGRESS` messages update the `role="status"` line while the
  popup is open (progress → «Готово» / error / «Отменено»). `GET_JOBS` restores
  an in-flight job when the popup is reopened.
- Queue (T11.3): the download slot is single, so a job started while another
  runs is queued (`START_JOB` answers `state: 'queued'`). The popup then shows
  «В очереди» (`stateQueued`) and blocks the select of the waiting job, the
  same way `GET_JOBS` restoration does; the first progress message after the
  slot frees moves the status to progress. Error and cancellation of either
  the running or the waiting job are reflected like any other terminal state
  (`currentJobs` is keyed by kind, so the two selects never collide).
- On an unsupported page (`example.com`, the YouTube home page, Shorts) the
  section stays hidden, the status says «not a watch page», and the rest of
  the popup works.
- Permissions: if `GET_PERMISSIONS` reports missing host permissions (Firefox
  mainly), an explanation screen with a «Разрешить» button appears; it routes
  `REQUEST_PERMISSIONS` through the background (`permissions.request`, generous
  120 s timeout for the browser dialog).

## 3. Donate screen (`donate.js`)

- Wallets come from `WALLETS` (`src/shared/wallets.js`) — Solana, Bitcoin,
  Ethereum; addresses are canonical (`TASKS.md` §1.4) and are never logged.
- Each row: coin name + ticker, shortened address (`HZAvWSQXwH…tPqQo5Z6`),
  full address in `title` and in the clipboard, a «Копировать» button and a
  «Показать QR» toggle.
- Copy is `navigator.clipboard.writeText` (needs the `clipboardWrite`
  permission — Firefox rejects `writeText` without it); the status line shows
  «Скопировано» for 2.5 s or a clear failure text. No `alert`/`confirm`/`prompt`
  anywhere.
- QR is a local `<img src="qr/solana.svg">` — static SVGs generated from the
  addresses by `tools/make-qr.mjs` (dev-only `qrcode` dependency, nothing in
  the runtime bundle, no external QR services). At most one QR is open at a
  time; the state survives the language re-render.
- «Назад» (or `Esc`) returns to the main screen and focuses the donate button.

## 4. Dev-only diagnostics

`#diagnostics-slot` is empty in the release markup and stays empty in the
release build. The dev entry `popup-dev.js` imports `popup.js` and mounts
`diagnostics.js` (`mountDiagnostics(slot, { detectSite })`) into it: ping the
background, probe the content script, download/copy the log report, clear the
ring, the verbose flag. The site-specific part arrives through `detectSite`
options, so the diagnostics module knows nothing about any site. The full
journal spec is [`logging.md`](../logging.md).

## 5. Testing

- `npm run preview` → `http://localhost:8923/popup` — the stand renders the
  real popup with a `chrome.*` stub (a `navigator.clipboard` stub writes to
  `__previewCopied`).
- `npm run test:popup` (`tools/popup-preview-check.mjs`) — headless Chromium
  against the stand: fallback download, donate screen (open/copy/QR/back/Esc),
  widths 320/360/400 × light/dark, zero exceptions, no settings in the markup.
  Screenshots go to `dist/screenshots/`.