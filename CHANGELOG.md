# CHANGELOG

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versions follow
[Semantic Versioning](https://semver.org/). Entries are written in English.

Only `## [Unreleased]` lives in this file. The `/release` and `/release_patch`
commands move its entries to `docs/releases/vX.Y.Z.md` and clear the file.
Releases are archived in [docs/releases/](docs/releases/README.md); the condensed
history of 0.1.0–0.8.1 is in [docs/releases/0.x.md](docs/releases/0.x.md).

## [Unreleased]

### Changed

- Media transport runs in the page context (ADR-19, T14.2): the tab's content
  script pulls `googlevideo` chunks (1 MiB, `credentials: 'omit'`, URL
  unmodified) over the `MEDIA_OPEN`/`MEDIA_CHUNK`/`MEDIA_ABORT` bridge, while
  the offscreen/background pipeline only consumes them; the transport itself
  moved to `src/shared/fetch-file.js`. Per-chunk retries and per-kind
  `403/410` handling stay content-side; the bridge falls back to a local
  fetch when no tab is involved.

### Fixed

- Offscreen tab requests are relayed through the background (`MEDIA_RELAY`):
  the Chrome offscreen document supports only `runtime`, so `sendToTab` there
  had no transport and every media job died with NO_RECEIVER.
- Chunk buffers are encoded with index-based base64: Firefox wraps fetch
  bodies in a foreign-realm (Xray) view whose species methods (`subarray`,
  spread) are denied with «Permission denied to access property "constructor"».
