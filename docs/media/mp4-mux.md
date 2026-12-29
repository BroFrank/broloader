# MP4 — Muxing and Chunked Fetch

> **Status:** current (phase 16, T17.1, 2026-12-29; formerly phase 14 T14.3 and phase 13 T13.3).
> Code:
> [`src/background/mux.js`](../../src/background/mux.js) (runners),
> [`src/sites/youtube/content/pipeline.js`](../../src/sites/youtube/content/pipeline.js)
> (page-side execution),
> [`src/background/stage-host.js`](../../src/background/stage-host.js)
> (staged bridge host),
> [`src/shared/fetch-file.js`](../../src/shared/fetch-file.js)
> (transport), [`src/background/staging.js`](../../src/background/staging.js)
> (disk staging, ADR-18),
> [`src/sites/youtube/background/picker.js`](../../src/sites/youtube/background/picker.js)
> (stream choice). Since T14.3 the runners execute in the content script
> (page origin, ADR-19), yielding the event loop between chunks/batches;
> staged files and `blob:` URLs live in the extension context (`offscreen` in
> Chrome, background page in Firefox), reached through the `STAGED_*` bridge
> (§3). The service worker only coordinates the job.

## 1. Why mp4box and not ffmpeg

| Option | Pros | Cons |
|---|---|---|
| **mp4box.js, no re-encode** (chosen) | ≈ 1 МБ bundled, H.264+AAC → valid MP4, faststart | memory discipline, `timescale` handling |
| ffmpeg.wasm | every container | +31 МБ, CSP (`wasm-unsafe-eval`), slow |
| muxed 360p only | trivial | gives up the 1080p requirement |

YouTube's split streams (adaptive video + AAC audio) are both MP4 containers,
so muxing is a pure box remux: samples are copied, only the container
structure is rebuilt. The bundle budget (< 2 МБ, AGENTS.md §3) rules out
ffmpeg; no WebAssembly is used anywhere in the project.

## 2. Pipeline (`runMux`)

Video and audio streams are ingested **sequentially** (one at a time — memory):

1. The input side is an mp4box `createFile()` parser fed with the byte stream
   (§3). `onReady` picks the first video (or audio) track, `setExtractionOptions`
   with `nbSamples: BATCH_SAMPLES` (256) turns it into sample delivery —
   `onSamples` fires every 256 samples instead of once at track end (see
   «Memory during a job» below).
2. `onSamples` hands each batch to the output sink, which copies the sample
   bytes, records a sample meta (`duration`, `cts`, `dts`, `is_sync`, the
   track `timescale`, the description box) and calls
   `releaseUsedSamples` — the parser's buffers are freed as soon as the data
   is copied out. `stream.cleanBuffers()` is called after every append, so a
   long 1080p never holds the whole file in memory.
3. The sink emits **fragmented output in batches of 256 samples or 1 МБ**:
   a `moof` (with `trun.data_offset` fixed to `moof.size + 8`) followed by an
   `mdat` header and the sample bytes. Each batch is written straight into the
   staged file (`staging.js`, ADR-18, T9.4) — only the batch is in memory, the
   whole MP4 is never assembled as one `Blob`. Writes are serialized through a
   promise chain, and the ingest loop awaits it after every `appendBuffer`, so
   the queue never grows deeper than one buffer.
4. After both streams, the header (`ftyp` + `moov`) is serialized and written
   **first**, then the payload is streamed into the final file through its
   `blob:` URL (`copyStagedFile`: fetch → body reader → `write` per chunk,
   size verified, yielding every 16 reader chunks). This is the faststart
   layout — `moov` precedes `mdat`, players can start before the end; the
   payload file is removed once copied. In the page pipeline the final file
   lives in the extension-context staged host, so `STAGED_COPY` runs
   `copyStagedFile` there (`stage-host.js`) and the large payload never
   crosses back to the page.

Track descriptions are taken from the input stsd entry (`avcC`, `hvcC`,
`vpcC`, `av1C`…), so codec config is preserved verbatim. Each track keeps its
own `timescale` — no rescaling, no A/V drift by construction.

Progress mapping: video 0–50 %, audio 50–75 %, finalize → 95 %. The runners
stop at 95; 96–100 belongs to the `saving` stage in `jobs.js` (otherwise
progress visibly bounced 100 → 96 at the stage seam).

### Memory during a job

Retention mid-job is bounded, and was measured in T13.3 (headless Brave,
1080p — a 118 МиБ stream, in the runner context; T14.3 keeps the same batching
and disk staging, now in the content script with event-loop yields):

- **Sample delivery is batched.** `setExtractionOptions` passes
  `nbSamples: BATCH_SAMPLES` (256). With mp4box's default
  (`Number.MAX_SAFE_INTEGER`) the parser pushes every sample into its
  extraction list and fires a single `onSamples` at track end — for a 1080p
  stream that is a linear heap growth of ≈ 1× the stream (T13.2 baseline:
  6 → 118 МиБ between 1 % and 49 % of the download). With the batch,
  `onSamples` fires mid-stream and `releaseUsedSamples` frees each batch
  right after the sink has copied it.
- **Raw chunk buffers stay at one or two chunks.** `getSample` marks the
  bytes a sample consumed and `appendBuffer` prunes fully consumed buffers
  at the end of every call; the explicit `stream.cleanBuffers()` after each
  append is a belt-and-braces extra.
- **The sink holds only the current batch** (≤ 256 samples / ≤ 1 МБ, step 3);
  the payload lands on disk batch by batch. The OPFS writable materializes
  on `close` — at the end of each stream, not continuously.

Measured with the batch: the runner heap stays at 8–28 МиБ across the
whole download (≤ 0.25× the stream), the live set under a network pause is
8.8 МиБ, the peak is 53.3 МиБ (0.45× the finished file) at `mux`
completion — moov assembly, the payload `close`/materialization and the
copy into the final staged file are the bounded remainder. After completion
the heap drops to ≈ 2.4 МиБ. The same run before the fix grew linearly to
≈ 1.9× the stream and peaked at ~403 МиБ (3.4× the file) on `stream_done`.
The gate is peak < 2× the file, so the 2.5 GiB video limit keeps a comfortable
margin.

## 3. Transport (`fetch-file.js`, executed in the content script)

Since T14.3 the content script itself runs the pipeline
(`sites/youtube/content/pipeline.js`) and pulls media directly with
`shared/fetch-file.js` in the page context (`https://www.youtube.com` origin —
the same origin the player itself uses, `credentials: 'omit'`, URL never
modified). Chunks travel to the staged host as `STAGED_*` messages over the
single channel (`shared/messaging.js`, base64 because JSON messaging does not
carry `ArrayBuffer`); `STAGED_COPY` does the payload-to-final copy in the
host. The background dispatches `PIPELINE_RUN`/`PIPELINE_CANCEL` and receives
`PIPELINE_PROGRESS`/`PIPELINE_DONE`/`PIPELINE_FAILED`.

Compatibility layer retained from T14.2:
[`src/background/media-source.js`](../../src/background/media-source.js) and
[`src/sites/youtube/content/media-streams.js`](../../src/sites/youtube/content/media-streams.js)
still speak `MEDIA_OPEN` / `MEDIA_CHUNK` / `MEDIA_ABORT` (pull, base64); the
Chrome offscreen document has no `tabs` API, so `MEDIA_RELAY` relays from
offscreen through the background. The main T14.3 pipeline does not use that
hop.

The transport itself — [`src/shared/fetch-file.js`](../../src/shared/fetch-file.js) —
is unchanged (`host_permissions` stays in the manifest as a safety net):

- **One chunk = 1 MiB**, sequential `Range: bytes=start-end` requests,
  `Content-Range` parsed to advance. 1 MiB is the compatibility minimum:
  VISIONOS answers 206 on any range, ANDROID answers **403 on repeated
  ranges** — accepted chunks are never requested again on success.
- Hard cap `MAX_CHUNKS = 4096` per stream (≈ 4 GiB — a sanity fence, not a
  real limit; covers the 2.5 GiB video cap with headroom).
- Chunk-level failures retry inside `fetch-file.js`: up to **8 attempts** with
  capped exponential backoff (250 → 500 → 1000 ms, capped at 1000 ms) and a
  **15 s timeout** per request/body attempt, so a hanging request is aborted and
  retried well before 30 s. Only the current Range chunk is retried — accepted
  chunks, progress and already downloaded streams stay intact. The error carries
  `offset` / `end` / `attempt` / `phase` / `status` / `errorName`.
- `403`/`410` on any chunk → `FORBIDDEN` immediately (no chunk-level retry —
  the URL is dead; the job-level re-resolve handles it, §5).
- `noRange: true` (formats topped up from ANDROID): `fetchWhole` pulls the
  stream in a **single request without Range** — such URLs serve exactly one
  request. It uses the same timeout on the request and body reads and retries
  only before the first byte is yielded.
- `collectStream` concatenates a stream into one `ArrayBuffer` (used by the
  MP3 path, which needs the whole file to decode).

## 4. Limits

| Limit | Value | Enforcement |
|---|---|---|
| File size | 2.5 GiB (`MAX_VIDEO_BYTES`) | checked before any byte is fetched (`TOO_BIG`); the picker also flags over-limit items `tooBig` (audio: 1.5 GiB, `MAX_AUDIO_BYTES`) |
| Streams | video `video/mp4` `avc1`/`av01` ≤ 1080p + audio `mp4a` itag 140 | `picker.js`; no AAC → no split option |
| Memory | chunk 1 MiB + batch ≤ 1 МБ | the whole file is never one `ArrayBuffer`/`Blob`; batches go through `STAGED_*` to the staged file (ADR-18); event loop yields after each chunk/batch; measured mid-job ≤ 0.25× the stream, peak 0.45× (T13.3, §2; same bounds in the page pipeline) |

## 5. Fast path and failure handling

- **Muxed itag 18 (360p)** — one file, no muxing: `runFetch` writes it to the
  staged file chunk by chunk (Range chunks, or one `noRange` request when it
  came from ANDROID). VISIONOS no longer returns muxed, so it is topped up from IOS
  (normal Range) or ANDROID (`noRange`) — `innertube.muxed_topup`, see
  [`../sites/youtube.md`](../sites/youtube.md) §5.
- **Expired URL** (`FORBIDDEN`, 403/410 from the chunk layer): the job does
  one fresh re-resolve (`retryPlan`, `force: true`) and continues with the
  fresh URLs; the second `FORBIDDEN` surfaces as an error.
- **Network failure or timeout of a stream** (`NETWORK`/`TIMEOUT` after the
  chunk retries): the job fails with the corresponding clear error and its
  details — it does **not** switch to a lower video height or audio bitrate.
  The selected `optionId`/source stay unchanged.
- **Missing format after re-resolve**: `NO_FORMATS`/`UNPLAYABLE` is surfaced
  instead of substituting another quality.
- **Cancel**: `AbortSignal` unwinds the fetch loop; the background sends
  `PIPELINE_CANCEL` to the tab (and drops the job's staged key), the page
  aborts the fetch and sends `STAGED_CANCEL` for open handles. In the save
  window a complete download is erased (`eraseIfComplete`, fixed in 0.8.1).
  Cancel and failure also remove the staged files, so nothing is left on disk.

## 6. Output and save

The runner returns `{ blobUrl, sizeBytes, key }` (in the page pipeline the
host's `STAGED_FINISH` result travels in `PIPELINE_DONE`; the `key` is the
staged file name, kept in `job.stagingKey` for cleanup in T9.6); `jobs.js`
hands the blob URL to the `downloads` API (`conflictAction: 'uniquify'`) with
the filename `{title} [{videoId}] {quality}.mp4` (sanitized, ≤ 180 chars,
`shared/filename.js`), then revokes the object URL (in Chrome the revoke is
sent to the offscreen host via `OFFSCREEN_REVOKE`). The staged file is
finished with `mimeType: 'video/mp4'`: OPFS keeps no MIME, and the type is
what Chromium uses for the fallback download name's extension
(`../troubleshooting.md` §2).

Acceptance: an output MP4 plays with sound (`ffprobe`), and its size matches
the picker's label ±3 % — muxing does not change the size (§4 of
[`../sites/youtube.md`](../sites/youtube.md) §7 for the reference numbers).

## Related

- [`mp3.md`](mp3.md) — the audio pipeline (same transport layer and staging).
- [`../decisions.md`](../decisions.md) ADR-18 — why intermediate files go to OPFS.
- [`../sites/youtube.md`](../sites/youtube.md) — InnerTube, `noRange`, sizes.
- [`../architecture.md`](../architecture.md) §3 — job lifecycle around this code.