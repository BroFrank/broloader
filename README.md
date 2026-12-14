# BroLoader

**English** · [Русский](README.ru.md)

A local browser extension for **Brave (Chromium)** and **Firefox**. On a `youtube.com/watch` page, two native-looking dropdown pills appear under the player, to the left of the like/share buttons:

- **Video** — MP4 qualities `1080p`, `720p`, `480p`, `360p`, `240p`;
- **Audio** — `MP3 128`, `MP3 192`, `MP3 320`.

Every option shows the **exact file size** before you pick it (`1080p · 118 МБ`). Choosing an option **starts the download immediately** — no extra "Download" button. The pill itself shows progress, then "Done ✓", or the reason if something fails.

No telemetry, no cookies, no external servers: everything runs inside your browser.

![Closed controls on a YouTube watch page](docs/screenshots/phase8-matrix-closed-1440.png)

![Video list with file sizes](docs/screenshots/phase8-matrix-list-1440.png)

## Download

Grab the latest release from [GitHub Releases](https://github.com/BroFrank/broloader/releases).

> Release packages are coming soon. Until then, [build from source](#build-from-source).

## Install

### Requirements

- Node.js 20 or newer
- Brave / Chrome 116+ or Firefox 121+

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

## How it works

- Stream URLs come from YouTube's InnerTube API (client chain `VISIONOS → IOS → ANDROID`), fetched from the extension context so `Range` requests are not blocked by CORS.
- Video files are downloaded in 1 MiB `Range` chunks; MP4 muxing (video + AAC audio, H.264/AV1, no re-encode, faststart) is done with mp4box.js in the offscreen document (Chrome) or background page (Firefox).
- MP3 is transcoded in the browser: `decodeAudioData` → local lamejs → 44.1 kHz stereo.
- Download state lives in `storage.session`, so the task survives a page reload or a sleeping service worker.
- Settings (default quality, MP3 bitrate, filename template, language, debug log) are kept in the popup.
- A local diagnostic "black box" log (no telemetry) can be exported from the popup for troubleshooting.

## Build commands

```bash
npm install          # build dependencies (esbuild, web-ext)
npm run build        # dist/chrome and dist/firefox
npm run dev          # watch mode
npm run icons        # regenerate icons/16..128.png
npm run lint:firefox # web-ext lint -s dist/firefox
npm run test         # node --test: sizes and other pure functions
npm run preview      # local stand with a YouTube-page mock
```

`dist/` is a build artifact — do not edit or commit it.

## Documentation

- [PLAN.md](PLAN.md) — scope, phases, progress
- [AGENTS.md](AGENTS.md) — rules for working on the code
- [CHANGELOG.md](CHANGELOG.md) — version history

## Disclaimer

BroLoader is made for **educational purposes**. It is a personal project, not distributed through any store, and it may facilitate downloading content governed by [YouTube's Terms of Service](https://www.youtube.com/t/terms) — use it at your own risk and for personal, non-commercial use. BroLoader is not affiliated with, endorsed by, or associated with YouTube, Google, or Brave. All processing happens locally in your browser: no video data, identifiers, or analytics leave your machine.

## License

Personal project, not for redistribution. MP3 encoding uses [lamejs](https://github.com/zhuker/lamejs) (LGPL, see `src/vendor/lamejs`).