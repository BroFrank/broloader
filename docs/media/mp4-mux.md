# MP4 — Muxing and Chunked Fetch

> **Status:** current (phase 14, T14.2, 2026-12-19; formerly phase 13, T13.3).
> Code:
> [`src/background/mux.js`](../../src/background/mux.js) (orchestration),
> [`src/background/media-source.js`](../../src/background/media-source.js)
> (transport bridge),
> [`src/shared/fetch-file.js`](../../src/shared/fetch-file.js)
> (transport), [`src/background/staging.js`](../../src/background/staging.js)
> (disk staging, ADR-18),
> [`src/sites/youtube/background/picker.js`](../../src/sites/youtube/background/picker.js)
> (stream choice). Orchestration runs in the offscreen document (Chrome) or
> the background page (Firefox) — never on the main thread or in the service
> worker; the media bytes come from the tab (§3, ADR-19).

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
   size verified). This is the faststart layout — `moov` precedes `mdat`,
   players can start before the end; the payload file is removed once copied.

Track descriptions are taken from the input stsd entry (`avcC`, `hvcC`,
`vpcC`, `av1C`…), so codec config is preserved verbatim. Each track keeps its
own `timescale` — no rescaling, no A/V drift by construction.

Progress mapping: video 0–50 %, audio 50–75 %, finalize → 95 %. The runners
stop at 95; 96–100 belongs to the `saving` stage in `jobs.js` (otherwise
progress visibly bounced 100 → 96 at the stage seam).

### Memory during a job

Retention mid-job is bounded, and measured (T13.3, headless Brave, offscreen,
1080p — a 118 МиБ stream):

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

Measured with the batch: the offscreen heap stays at 8–28 МиБ across the
whole download (≤ 0.25× the stream), the live set under a network pause is
8.8 МиБ, the peak is 53.3 МиБ (0.45× the finished file) at `mux`
completion — moov assembly, the payload `close`/materialization and the
copy into the final staged file are the bounded remainder. After completion
the heap drops to ≈ 2.4 МиБ. The same run before the fix grew linearly to
≈ 1.9× the stream and peaked at ~403 МиБ (3.4× the file) on `stream_done`.
The gate is peak < 2× the file, so the 2 ГиБ video limit keeps a comfortable
margin.

## 3. Transport (`fetch-file.js`, run by the tab)

Since ADR-19 (T14.2) the bytes are pulled **by the page**: the tab's content
script runs the transport in the page context (`https://www.youtube.com`
origin — the same origin the player itself uses, `credentials: 'omit'`, the
URL is never modified). The background only coordinates:
[`src/background/media-source.js`](../../src/background/media-source.js)
(the bridge) and
[`src/sites/youtube/content/media-streams.js`](../../src/sites/youtube/content/media-streams.js)
(the per-tab stream registry) speak `MEDIA_OPEN` / `MEDIA_CHUNK` /
`MEDIA_ABORT` over the single channel (`shared/messaging.js`); chunks travel
as base64 strings because JSON messaging does not carry `ArrayBuffer`. The
model is pull — one chunk per message — so backpressure and cancel semantics
of the original generator are preserved; without a `tabId` the bridge falls
back to a local `fetchStream`/`fetchWhole` in its own context. The Chrome
offscreen document has no `tabs` API (only `runtime`), so there the bridge
relays tab requests through the background (`MEDIA_RELAY`: offscreen →
background → tab); Firefox runs the pipeline in the background page, where
`sendToTab` is used directly.

The transport itself — [`src/shared/fetch-file.js`](../../src/shared/fetch-file.js) —
is unchanged (`host_permissions` stays in the manifest as a safety net):

- **One chunk = 1 MiB**, sequential `Range: bytes=start-end` requests,
  `Content-Range` parsed to advance. 1 MiB is the compatibility minimum:
  VISIONOS answers 206 on any range, ANDROID answers **403 on repeated
  ranges**, so no chunk is ever requested twice.
- Hard cap `MAX_CHUNKS = 4096` per stream (≈ 4 GiB — a sanity fence, not a
  real limit; covers the 2.5 GiB phase-15 cap with headroom).
- A failed chunk retries with exponential backoff: 4 attempts total,
  500 → 1000 → 2000 ms. One transient failure no longer breaks a
  three-minute download. The error carries `offset` / `attempt` / status
  (Chromium network errors arrive without a status, so the name goes too).
- `403`/`410` on any chunk → `FORBIDDEN` immediately (no chunk-level retry —
  the URL is dead; the job-level re-resolve handles it, §5).
- `noRange: true` (formats topped up from ANDROID): `fetchWhole` pulls the
  stream in a **single request without Range** — such URLs serve exactly one
  request.
- `collectStream` concatenates a stream into one `ArrayBuffer` (used by the
  MP3 path, which needs the whole file to decode).

## 4. Limits

| Limit | Value | Enforcement |
|---|---|---|
| File size | 2 GiB (`MAX_VIDEO_BYTES`) | checked before any byte is fetched (`TOO_BIG`); the picker also flags over-limit items `tooBig` (audio: 1 GiB, `MAX_AUDIO_BYTES`) |
| Streams | video `video/mp4` `avc1`/`av01` ≤ 1080p + audio `mp4a` itag 140 | `picker.js`; no AAC → no split option |
| Memory | chunk 1 MiB + batch ≤ 1 МБ | the whole file is never one `ArrayBuffer`/`Blob`; batches go to the staged file (ADR-18); measured mid-job ≤ 0.25× the stream, peak 0.45× (T13.3, §2) |

## 5. Fast path and fallbacks

- **Muxed itag 18 (360p)** — one file, no muxing: `runFetch` writes it to the
  staged file chunk by chunk (Range chunks, or one `noRange` request when it
  came from ANDROID). VISIONOS no longer returns muxed, so it is topped up from IOS
  (normal Range) or ANDROID (`noRange`) — `innertube.muxed_topup`, see
  [`../sites/youtube.md`](../sites/youtube.md) §5.
- **Expired URL** (`FORBIDDEN`, 403/410 from the chunk layer): the job does
  one fresh re-resolve (`retryPlan`, `force: true`) and continues with the
  fresh URLs; the second `FORBIDDEN` surfaces as an error.
- **Network failure of a video stream** (`NETWORK`/`TIMEOUT` after the
  chunk retries): the job switches to the **next lower height**
  (`pickLowerVideoOption`, `job.fallback`) instead of retrying the same
  height — a broken 1080p stream should not make the user wait on it.
  At most `MAX_ATTEMPTS = 5` attempts overall; the last attempt rethrows.
- **Cancel**: `AbortSignal` unwinds the fetch loop; in the save window a
  complete download is erased (`eraseIfComplete`, fixed in 0.8.1). Cancel and
  failure also remove the staged files, so nothing is left on disk.

## 6. Output and save

The runner returns `{ blobUrl, sizeBytes, key }` (the `key` is the staged
file name, kept in `job.stagingKey` for the cleanup in T9.6); `jobs.js` hands
the blob URL to the `downloads` API (`conflictAction: 'uniquify'`) with the filename
`{title} [{videoId}] {quality}.mp4` (sanitized, ≤ 180 chars,
`shared/filename.js`), then revokes the object URL. The staged file is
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