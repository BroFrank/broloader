# Logging (dev-only journal)

> **Status:** stub (phase 4, T4.6). The full specification is `AGENTS.md`
> §10.1 (Russian); this page fixes the shape of the mechanism.

## Dev-only

The journal exists only in the dev build (`npm run build`). The release build
(`npm run build:release`) ships no journal code, no diagnostic UI and no log
strings:

- `src/shared/log.js` (facade over `src/diagnostics/index.js`) is aliased to
  `src/diagnostics/noop.js`, and `src/background/log-store.js` (facade over
  `src/diagnostics/store.js`) to `src/diagnostics/store-noop.js` — the call
  sites do not change (esbuild alias in `build.mjs`);
- entries are split: `background/index-dev.js` and `popup/popup-dev.js` mount
  the journal and the diagnostics slot; the release entries (`index.js`,
  `popup.js`) do not;
- `_locales` ru/en lose the 26 diagnostics-only keys (98 → 72) — both the
  copied tables and the tables inlined into bundles (`releaseLocalesPlugin`).
  The filter is `filterDiagnosticKeys` in `build.mjs`; the no-op modules and
  the filter are covered by `test/log-noop.test.js` and
  `test/locales.test.js`.

`npm run verify:release` checks the result: forbidden strings (`log:head`,
`log:errors`, `log:chunk:`, `LOG_APPEND`, `broloader-log`, `popupDiagnostics`,
`verbose`, …), DOM hacks, remote code, size < 2 MiB. `--mode dev` requires the
opposite — that the log strings are present.

## API and write path

All writes go through the `shared/log.js` facade: `logInfo`, `logWarn`,
`logError`, `logErrorFrom`, `logDebug` (+ legacy `log`), `initLogging`,
`flushLog`, `setDebug`, `isDebugEnabled`, `getLogContext`. Content, offscreen
and popup send entries to the background over the single message channel
(`LOG_APPEND`); only the background writes `storage.local`. `warn`/`error`
and key transitions are always recorded; `debug` only with the `debug` flag
in `storage.local`, at most one record per second per `scope.event`
(throttle). Events are named `<scope>.<event>`; the console mirrors the
journal only in debug mode (prefix `broloader`).

## Ring buffer

`storage.local`: `log:head`, `log:chunk:<n>` (50 entries / 32 KiB per chunk),
`log:errors`. Caps: ~800 entries / 256 KiB / 100 errors; `pruneStaleErrors`
drops the error window along with the ring. No telemetry, no remote sends.

## Redaction

`diagnostics/redact.js` (pure, tested in `test/log.test.js`): URLs keep only
origin + path (query and hash → `[redacted]`); strings are truncated at 300
characters; `Error` → name/message/code and up to 5 stack lines; fields
`token`, `secret`, `signature`, `sig`, `key`, `api_key`, `visitorData`,
`cookie`, `authorization`, `password`, `pot`, `title`, `filename` →
`[redacted]` (depth ≤ 4, arrays ≤ 10, circular references marked). Media-URL
query parameters, tokens, `visitorData`, API keys, cookies and full video
titles never reach the journal.

## Report

`diagnostics/report.js` builds a Markdown report plus raw JSONL from the ring
and an environment snapshot (version, browser, locale, page URL without
query, viewport). The dev popup (diagnostics slot) offers «Скачать отчёт»,
«Копировать отчёт», «Очистить журнал», «Проверить страницу» and the verbose
flag; the popup can also read `storage.local` directly, so the report survives
a sleeping background. Messages: `LOG_APPEND`, `LOG_FLUSH`, `GET_REPORT`,
`CLEAR`.

## Sentinel events

`ui.anchor_missing`, `ui.retry_exhausted` (controls never appeared on a page
with a `videoId`), `job.stalled` (25 s without progress), `popup.probe` /
`popup.probe_failed` (content script not answering), `save.interrupted`
(downloads API failure).