# Logging (dev-only journal)

> **Status:** current (phase 16, T17.1, 2026-12-29). Code: `src/diagnostics/`,
> facades `src/shared/log.js` and `src/background/log-store.js`; tests
> `test/log.test.js`, `test/log-noop.test.js`, `test/locales.test.js`. The
> Russian summary is `AGENTS.md` §10.1; the code is the source of truth.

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
- `_locales` ru/en lose the 26 diagnostics-only keys (104 → 78) — both the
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

## Events

Events are named `<scope>.<event>`; the main scopes:

| Scope | Examples |
|---|---|
| `ui` | `mounted`, `state`, `select`, `start`, `cancel`, `formats`, `formats_error`, `mode`, `job_restore`, `job_error`, `job_done`, `permissions_request`, `anchor_missing`, `retry_exhausted` |
| `content` | `boot`, `unhandled_error`, `unhandled_rejection` |
| `bg` | `boot`, `installed`, `startup`, `suspend`, `permissions`, `unhandled_*` |
| `popup` | `probe`, `probe_failed`, `report_downloaded`, `report_copied`, `logs_cleared`, `verbose`, `permissions_*`, `formats_failed` |
| `innertube` | `visitor`, `visitor_failed`, `client_fail`, `muxed_topup`, `topup_fail` |
| `player` | `cache_hit`, `cache_skip`, `resolved` |
| `job` | `run`, `queued`, `queued_start`, `queued_cancel`, `state`, `resumed`, `retry`, `retry_plan`, `stalled`, `zombie`, `error` |
| `net` | `media_open`, `media_done` (compatibility bridge, `media-source.js`); `stream_open`, `stream_done`, `chunk_retry` (transport — the ring entries are written from the tab's content context, ADR-19) |
| `mux` / `mp3` / `fetch` / `pipeline` | `start`, `stream_done`, `decoded`, `done`, `cancel`, `notify_failed`, `staged_cancel_failed`, `payload_remove_failed` (runners + page pipeline, T14.3) |
| `staging` | `finish`, `prune`, `prune_failed`, `bridge_open`, `bridge_cancel`, `cancel_remove_failed`, `drop_failed` |
| `save` | `start`, `start_failed`, `search_failed`, `complete`, `interrupted`, `no_id` |
| `offscreen` | `unhandled_*` (save bridge only since T14.3) |
| `i18n` | `missing_key` |

Sentinel events (things that should not happen but are watched):
`ui.anchor_missing` and `ui.retry_exhausted` (the controls never appeared on a
page with a `videoId`; polling does not run on the home page or Shorts),
`job.stalled` (25 s without progress), `job.zombie` (a running job restored
from `storage.session` with no controller — its pipeline died with the previous
page instance — retired as `INTERRUPTED` after 60 s of silence),
`popup.probe` / `popup.probe_failed` (the content script does not answer),
`save.interrupted` (downloads API failure).