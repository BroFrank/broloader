# MP3 — Transcode Pipeline

> **Status:** current (phase 16, T17.1, 2026-12-29; formerly phase 14 T14.3 and phase 9 T9.5).
> Code:
> [`src/background/mp3.js`](../../src/background/mp3.js) (pipeline; pure
> helpers `floatTo16`, `resampleChannel`, `getStereoChannels`, `encodeMp3` are
> unit-tested),
> [`src/sites/youtube/content/pipeline.js`](../../src/sites/youtube/content/pipeline.js)
> (page-side execution), transport in
> [`src/shared/fetch-file.js`](../../src/shared/fetch-file.js), staged bridge
> [`src/background/stage-host.js`](../../src/background/stage-host.js) and
> disk staging in [`src/background/staging.js`](../../src/background/staging.js)
> (ADR-18). The pipeline runs in the content script page context (ADR-19,
> T14.3) — never in offscreen (Chrome keeps it only as the staged save bridge)
> or the background page; Web Audio is used there.

## 1. Why transcode

YouTube serves no MP3: the audio streams are AAC in MP4 (itag 140, 128 kbps)
and Opus in WebM (itag 251). Options considered:

| Option | Pros | Cons |
|---|---|---|
| **decodeAudioData + lamejs** (chosen) | ≈ 150 КБ bundled, no wasm/CSP, fast, works everywhere | correctness of the LAME port |
| ffmpeg.wasm | universal | +31 МБ, memory, CSP |
| deliver m4a as-is | trivial | does not meet the "MP3" requirement |

Pipeline: fetch the audio stream → `decodeAudioData` → normalize →
lamejs encode → staged file on disk. No ffmpeg anywhere.

## 2. Pipeline (`runMp3`)

1. **Fetch** (progress 0–40 %): the audio source is pulled by the content
   script through the same transport as the mux path — 1 MiB Range chunks, or
   one whole-stream request when the format is flagged `noRange` (ANDROID
   top-up). Chunks are concatenated into a single `ArrayBuffer`
   (`collectSource`, yielding `tick()` between chunks) — decoding needs the
   whole file.
2. **Decode** (progress → 55 %): `decodeAudioBuffer` prefers an
   `OfflineAudioContext(2, 1, 44100)` so the browser resamples to **44,1 kHz**
   during decode; falls back to a plain `AudioContext({ sampleRate: 44100 })`
   (closed afterwards). Failure → `MP3_FAILED`.
3. **Normalize** (`getStereoChannels`):
   - **mono → stereo**: channel 1 is duplicated (same reference for both
     channels — the encoder takes two Float32 arrays);
   - **resample to 44,1 kHz** if the buffer still arrived at another rate
     (e.g. 48 кГц Opus): linear interpolation, per channel.
   - An empty buffer → `NO_AUDIO` ("no audio in this video").
4. **Encode** (`encodeMp3`, progress 55–95 %): `lamejs.Mp3Encoder(2, 44100,
   bitrateKbps)`, driven in **1152-sample blocks** (one MPEG-1 Layer III
   frame). Each block goes Float32 [-1..1] → Int16 (`floatTo16`, clipped,
   `0x8000`/`0x7fff` scale) → `encodeBuffer`. Every 200 blocks the loop yields
   to the event loop (`tick()`, `setTimeout 0`) so progress updates and aborts
   are honored — encoding a long file never locks the page. Each written batch
   yields too. `encoder.flush()` appends the tail.
5. **Stage** (ADR-18, T9.5): frames are accumulated in a batch and handed to
   `write` as a whole (`MP3_BATCH_BYTES` = 1 MiB, same idea as the 1 MiB fetch
   chunk), so only one batch is alive at a time — the MP3 itself never sits in
   memory. In the page pipeline `write` sends `STAGED_WRITE` over the bridge
   to the staged host (`stage-host.js`); `STAGED_FINISH` closes the file and
   returns `{ blobUrl, sizeBytes, key }` from the extension context (offscreen
   in Chrome, background page in Firefox) — a lazy `File` handle, so the
   download does not read the file back either. Without a writer (`encodeMp3`
   called straight from the tests) the frames come back as an array; the
   writer path is checked to produce the same bytes. OPFS keeps no MIME, so
   `finish` wraps the file in a typed `File` without copying bytes: without
   it, Chromium's fallback download name loses even the extension
   (`docs/troubleshooting.md` §2). Cancel and failure remove the file
   (`staged.cancel()` → `STAGED_CANCEL`); the key travels in `PIPELINE_DONE`
   to `job.stagingKey`.

   The staged file is opened **after** decoding: while the source is being
   fetched and decoded there is nothing on disk yet, so an abort on those
   stages leaves no orphan. `staging.js` flushes the OPFS writable every
   32 MiB (T14.4) so the Firefox save host does not accumulate the stream in
   memory; Firefox sends binary 1 MiB chunks, Chrome base64.

The one thing that still lives in memory is the **source**: `decodeAudioData`
needs the whole `ArrayBuffer` (`collectSource`), and the decoded PCM is
stereo Float32 (≈ 0.34 МБ per second). That, not the output, is what the 2 h
limit is about (§3).

Progress map: 0–40 fetch / 40–55 decode / 55–95 encode (reported via
`PIPELINE_PROGRESS`); 96–100 is the save stage in `jobs.js` (the runner
deliberately stops at 95). `jobs.js` saves the `blobUrl` from
`PIPELINE_DONE` as `{title} [{videoId}] MP3 <bitrate>.mp3`.

## 3. Limits

| Limit | Value | Why / where |
|---|---|---|
| Duration | **2 h** (`MAX_MP3_DURATION_SEC`) | the *source* lives in page memory: stereo Float32 44,1 кГц ≈ 0.34 МБ/s → ≈ 2.5 ГБ peak; longer exhausts the tab (log analysis 10.12). The output does not add to that (T9.5 — frames go to disk). Enforced twice: `startJob` refuses (`TOO_LONG`) and `runMp3` re-checks as a second gate |
| File size | 1.5 GiB (`MAX_AUDIO_BYTES`) | its own audio limit (video: 2.5 GiB); MP3 items are flagged `tooBig` when over and annotated «больше 1,5 ГБ» |
| Concurrent jobs | 1 | `MAX_RUNNING_JOBS`, shared with video; the rest queue FIFO (`src/background/queue.js`) |
| Memory | batch ≤ 1 МиБ кадров | the whole MP3 is never one `ArrayBuffer`/`Blob` (ADR-18) |

The picker flags over-limit items `tooLong` / `tooBig` — they are listed with a
note, not hidden, so the user sees *why* the item is flagged. The limit is
computed from the **source duration**, since decoding is bounded by the
source, not the MP3 bitrate.

## 4. Sizes

The MP3 is re-encoded, so the label is computed from the target bitrate, not
the source content length:

```
sizeBytes = round(bitrateKbps × 1000 × durationSec / 8)
```

Reference video `dcKxYScvUsU` (234.2 s): MP3 128 / 192 / 320 = **3,6 / 5,4 /
8,9 МБ**. Default item: `mp3_192` (`defaultAudioId` — not the first list
item; the list runs high→low). Downloaded sizes are checked against the label
±3 %.

## 5. Edge cases

| Case | Behaviour |
|---|---|
| No audio stream at all | audio list empty → control `unavailable` ("no audio in this video") |
| Chunk timeout or network failure | retried in `fetch-file.js` (8 attempts, 15 s timeout per attempt, capped backoff; only the current chunk); selected MP3 bitrate and audio source are unchanged, and exhaustion surfaces `NETWORK`/`TIMEOUT` with details |
| Mono source | duplicated to stereo, tested (`test/mp3.test.js`) |
| 48 кГц Opus source | linear resample to 44,1 кГц, tested |
| Very short video | short buffers handled (empty channel data → `NO_AUDIO`), tested |
| Page reload while encoding | the page pipeline dies with the tab; job state lives in `storage.session`, and the watchdog retires a silent running job as `INTERRUPTED` after 60 s (`job.zombie`) and drains the queue (T11.4, T14.5 lifecycle) |
| Cancel | `PIPELINE_CANCEL` aborts the controller; `AbortSignal` checked per block/chunk; aborts the fetch and the encode loop; the staged file is removed (`STAGED_CANCEL`) |
| Disk full / OPFS gone while staging | `STORAGE_FAILED` ("нет места на диске"), the staged file is removed (`test/mp3.test.js`) |

## Related

- [`mp4-mux.md`](mp4-mux.md) — the video path and the shared transport.
- [`../decisions.md`](../decisions.md) ADR-18 — why intermediate files go to OPFS.
- [`../sites/youtube.md`](../sites/youtube.md) — audio source choice (itag 140 → 251), reference sizes.
- [`../architecture.md`](../architecture.md) §3 — job lifecycle around this code.