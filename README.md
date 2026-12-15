# BroLoader

**English** · [Русский](README.ru.md)

A local browser extension for conveniently downloading media.

## Download

Grab the latest release from [GitHub Releases](https://github.com/BroFrank/broloader/releases).

> Release packages are coming soon. Until then, [build from source](#build-from-source).

## Install

### Requirements

- Node.js 20 or newer
- Chrome 116+ or Firefox 121+

### Build from source

```bash
npm install
npm run build    # produces dist/chrome and dist/firefox
```

### Brave / Chrome

1. `npm run build`
2. Open `brave://extensions` (or `chrome://extensions`).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the `dist/chrome` folder.
5. After a rebuild, refresh the extension with the ↻ button on its card.

### Firefox

1. `npm run build`
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and select `dist/firefox/manifest.json`.
4. A temporary add-on lives until the browser restarts — load it again afterwards.

## Supported sites

| Site | Status |
|---|---|
| [YouTube](https://www.youtube.com) | ✅ watch pages |
| others | planned |

## Build commands

```bash
npm install          # build dependencies (esbuild, web-ext)
npm run build        # dist/chrome and dist/firefox
npm run build:release # release build: no logging or diagnostics
npm run verify:release # release gate (tools/verify-release.mjs)
npm run dev          # watch mode
npm run icons        # regenerate icons/16..128.png from assets/logo/b2.png
npm run qr           # regenerate assets/qr/*.svg from wallet addresses
npm run lint:firefox # web-ext lint -s dist/firefox
npm run test         # node --test: sizes and other pure functions
npm run test:popup   # headless popup checks on the preview stand
npm run preview      # local stand with a YouTube-page mock
```

`dist/` is a build artifact — do not edit or commit it.

## Documentation

Documentation lives in [`docs/`](docs/README.md) (English): architecture,
decision records, the site guide, media pipeline, UI, build, testing,
troubleshooting and the release history.

## Disclaimer

BroLoader is made for **educational purposes**. It is a personal project, not distributed through any store, and it may facilitate downloading content governed by [YouTube's Terms of Service](https://www.youtube.com/t/terms) — use it at your own risk and for personal, non-commercial use. BroLoader is not affiliated with YouTube or Google, nor endorsed by them. All processing happens locally in your browser: no video data, identifiers, or analytics leave your machine.

## License

Personal project, not for redistribution. MP3 encoding uses [lamejs](https://github.com/zhuker/lamejs) (LGPL, see `src/vendor/lamejs`).