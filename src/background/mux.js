// Склейка MP4 без перекодирования: mp4box.js, фрагментированный вывод
// с moov в начале (faststart). Работает в offscreen (Chrome) и background page (Firefox).
import { createFile, DataStream } from 'mp4box';
import { BroLoaderError, ERROR_CODES } from '../shared/errors.js';
import { logInfo } from '../shared/log.js';
import { fetchStream, fetchWhole } from './fetch-file.js';

const BATCH_SAMPLES = 256;
const BATCH_BYTES = 1024 * 1024;

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function abortError() {
  return new BroLoaderError(ERROR_CODES.CANCELLED, 'загрузка отменена');
}

function extractBoxPayload(box) {
  const stream = new DataStream();
  box.write(stream);
  const size = Number(box.size) || stream.buffer.byteLength;
  const bytes = new Uint8Array(stream.buffer, 0, Math.min(stream.buffer.byteLength, size));
  // Первые 8 байт — заголовок box (size + type), payload начинается с 9-го.
  return bytes.slice(8).buffer;
}

function findDescriptionBox(sampleEntry) {
  const names = ['av1C', 'hvcC', 'vpcC', 'av1c'];
  for (const name of names) {
    if (sampleEntry?.[name]) return sampleEntry[name];
  }
  const boxes = Array.isArray(sampleEntry?.boxes) ? sampleEntry.boxes : [];
  return boxes.find((box) => ['av1C', 'hvcC', 'vpcC'].includes(box?.type)) ?? null;
}

// mp4box.addTrack кладёт options.language и в числовой mdhd, и в строковый elng.
// Число в elng ломает размер бокса (NaN → 0), поэтому язык ставим вручную после.
function addOutputTrack(out, options, sourceTrak) {
  const trackId = out.addTrack({ ...options, language: 'und' });
  const trak = out.getTrackById(trackId);
  if (!trak) return trackId;

  const language = sourceTrak?.mdia?.mdhd?.language;
  if (typeof language === 'number') trak.mdia.mdhd.language = language;

  const languageString = sourceTrak?.mdia?.mdhd?.languageString;
  trak.mdia.elng.extended_language =
    typeof languageString === 'string' && languageString ? languageString : 'und';
  return trackId;
}

function addVideoTrack(out, input, track) {
  const trak = input.getTrackById(track.id);
  const sampleEntry = trak.mdia.minf.stbl.stsd.entries[0];
  const options = {
    id: 1,
    timescale: trak.mdia.mdhd.timescale,
    hdlr: 'vide',
    width: track.video?.width ?? sampleEntry.width,
    height: track.video?.height ?? sampleEntry.height,
    type: sampleEntry.type,
    duration: trak.mdia.mdhd.duration,
    name: 'BroLoader video',
  };

  if (sampleEntry.avcC) {
    options.avcDecoderConfigRecord = extractBoxPayload(sampleEntry.avcC);
  } else {
    const description = findDescriptionBox(sampleEntry);
    if (description) options.description = description;
  }
  return addOutputTrack(out, options, trak);
}

function addAudioTrack(out, input, track) {
  const trak = input.getTrackById(track.id);
  const sampleEntry = trak.mdia.minf.stbl.stsd.entries[0];
  const esds = sampleEntry.esds ?? sampleEntry.wave?.esds ?? null;
  const options = {
    id: 2,
    timescale: trak.mdia.mdhd.timescale,
    hdlr: 'soun',
    type: sampleEntry.type,
    channel_count: sampleEntry.channel_count,
    samplerate: sampleEntry.samplerate,
    samplesize: sampleEntry.samplesize,
    duration: trak.mdia.mdhd.duration,
    name: 'BroLoader audio',
  };
  if (esds) options.description = esds;
  return addOutputTrack(out, options, trak);
}

// Копит выборки и пишет их пачками: один moof на 256 кадров вместо moof на кадр.
function createSink(out, trackId) {
  const trak = out.getTrackById(trackId);
  const parts = [];
  let batch = [];
  let batchBytes = 0;

  function flush() {
    if (batch.length === 0) return;
    const metas = [];
    let total = 0;
    for (const sample of batch) {
      const meta = {
        number: trak.samples.length,
        track_id: trackId,
        timescale: trak.mdia.mdhd.timescale,
        description_index: 0,
        description: trak.mdia.minf.stbl.stsd.entries[0],
        size: sample.data.byteLength,
        alreadyRead: sample.data.byteLength,
        duration: sample.duration,
        cts: sample.cts,
        dts: sample.dts,
        is_sync: sample.is_sync,
      };
      trak.samples.push(meta);
      trak.samples_size += meta.size;
      trak.samples_duration += meta.duration;
      if (trak.first_dts === undefined) trak.first_dts = sample.dts;
      metas.push(meta);
      total += meta.size;
    }

    const data = new Uint8Array(total);
    let offset = 0;
    for (const sample of batch) {
      data.set(sample.data, offset);
      offset += sample.data.byteLength;
    }

    const moof = out.createMoof(metas);
    moof.computeSize();
    // mdat идёт сразу за moof, его заголовок — 8 байт.
    moof.trafs[0].truns[0].data_offset = moof.size + 8;

    const moofStream = new DataStream();
    moof.write(moofStream);
    const moofBytes = new Uint8Array(
      moofStream.buffer,
      0,
      moofStream.getPosition() || moof.size,
    ).slice();

    const header = new Uint8Array(8);
    new DataView(header.buffer).setUint32(0, data.byteLength + 8);
    header.set([0x6d, 0x64, 0x61, 0x74], 4); // 'mdat'

    parts.push(new Blob([moofBytes, header, data]));
    batch = [];
    batchBytes = 0;
  }

  return {
    add(samples) {
      for (const sample of samples) {
        if (!sample?.data) continue;
        const data = new Uint8Array(sample.data.byteLength);
        data.set(sample.data);
        batch.push({
          data,
          duration: sample.duration,
          cts: sample.cts,
          dts: sample.dts,
          is_sync: sample.is_sync,
        });
        batchBytes += data.byteLength;
        if (batch.length >= BATCH_SAMPLES || batchBytes >= BATCH_BYTES) flush();
      }
    },
    finish() {
      flush();
      return parts;
    },
  };
}

async function ingestStream({
  url,
  expectedBytes,
  signal,
  noRange = false,
  out,
  kind,
  createTrack,
  onBytes,
}) {
  const input = createFile();
  let failure = null;
  let sink = null;
  let trackId = null;
  let bytesReceived = 0;

  input.onError = (error) => {
    failure = new BroLoaderError(ERROR_CODES.MUX_FAILED, `mp4box: ${error}`);
  };

  input.onReady = (info) => {
    const tracks = kind === 'video' ? info.videoTracks : info.audioTracks;
    const track = tracks?.[0];
    if (!track) {
      failure = new BroLoaderError(
        kind === 'video' ? ERROR_CODES.NO_VIDEO : ERROR_CODES.NO_AUDIO,
        `в потоке нет ${kind === 'video' ? 'видео' : 'аудио'}`,
      );
      return;
    }
    trackId = track.id;
    const outputTrackId = createTrack(out, input, track);
    sink = createSink(out, outputTrackId);
    input.setExtractionOptions(track.id, null, { nbSamples: Number.MAX_SAFE_INTEGER });
    input.start();
  };

  input.onSamples = (id, user, samples) => {
    if (!sink || samples.length === 0) return;
    sink.add(samples);
    // Данные уже скопированы в выходной файл — входные можно освободить.
    input.releaseUsedSamples(id, samples[samples.length - 1].number + 1);
  };

  let offset = 0;
  const stream = noRange
    ? fetchWhole({
        url,
        expectedBytes,
        signal,
        onProgress: ({ received, total }) => {
          bytesReceived = received;
          onBytes?.({ received, total });
        },
      })
    : fetchStream({
        url,
        expectedBytes,
        signal,
        onProgress: ({ received, total }) => {
          bytesReceived = received;
          onBytes?.({ received, total });
        },
      });

  for await (const buffer of stream) {
    if (signal?.aborted) throw abortError();
    if (failure) throw failure;
    buffer.fileStart = offset;
    input.appendBuffer(buffer);
    offset += buffer.byteLength;
    // Сырые буферы больше не нужны — иначе длинное 1080p держит весь файл в памяти.
    input.stream.cleanBuffers?.();
    if (failure) throw failure;
  }

  if (failure) throw failure;
  if (!sink) {
    throw new BroLoaderError(
      kind === 'video' ? ERROR_CODES.NO_VIDEO : ERROR_CODES.NO_AUDIO,
      'не удалось разобрать поток',
    );
  }

  input.flush();
  await tick();
  if (failure) throw failure;
  return { parts: sink.finish(), bytesReceived };
}

function serializeHeader(out) {
  const stream = new DataStream();
  out.ftyp.write(stream);
  out.moov.write(stream);
  return new Uint8Array(stream.buffer, 0, stream.getPosition()).slice();
}

// fetchStream/fetchWhole отдают прогресс одним объектом { received, total }.
// Раньше mapper читал позиционные аргументы и получал NaN — весь прогресс
// склейки был пустым (разбор лога 10.12, пункты 1 и 8).
export function progressMapper(onProgress, from, to, expectedBytes) {
  return ({ received, total }) => {
    const size = Number(total) || Number(expectedBytes) || 0;
    if (size <= 0) return;
    const ratio = Math.max(0, Math.min(1, Number(received) / size));
    onProgress?.(from + (to - from) * ratio);
  };
}

/**
 * Скачивает video+audio и склеивает их в MP4.
 * @param {{
 *   video: { url: string, contentLength?: number, noRange?: boolean },
 *   audio: { url: string, contentLength?: number, noRange?: boolean },
 * }} payload
 * @param {{ signal?: AbortSignal, onProgress?: (progress: number) => void }} [options]
 * @returns {Promise<{ blobUrl: string, sizeBytes: number }>}
 */
export async function runMux(payload, { signal, onProgress } = {}) {
  if (!payload?.video?.url || !payload?.audio?.url) {
    throw new BroLoaderError(ERROR_CODES.NO_FORMATS, 'нет потоков для склейки');
  }
  if (signal?.aborted) throw abortError();

  const out = createFile();
  onProgress?.(0);
  const startedAt = Date.now();
  logInfo('mux', 'start', {
    videoBytes: payload.video.contentLength ?? null,
    audioBytes: payload.audio.contentLength ?? null,
  });

  const video = await ingestStream({
    url: payload.video.url,
    expectedBytes: payload.video.contentLength,
    signal,
    noRange: payload.video.noRange === true,
    out,
    kind: 'video',
    createTrack: addVideoTrack,
    onBytes: progressMapper(onProgress, 0, 50, payload.video.contentLength),
  });
  onProgress?.(50);
  logInfo('mux', 'stream_done', {
    kind: 'video',
    expected: payload.video.contentLength ?? null,
    received: video.bytesReceived,
    parts: video.parts.length,
    ms: Date.now() - startedAt,
  });

  const audio = await ingestStream({
    url: payload.audio.url,
    expectedBytes: payload.audio.contentLength,
    signal,
    noRange: payload.audio.noRange === true,
    out,
    kind: 'audio',
    createTrack: addAudioTrack,
    onBytes: progressMapper(onProgress, 50, 75, payload.audio.contentLength),
  });
  onProgress?.(75);
  logInfo('mux', 'stream_done', {
    kind: 'audio',
    expected: payload.audio.contentLength ?? null,
    received: audio.bytesReceived,
    parts: audio.parts.length,
    ms: Date.now() - startedAt,
  });

  const header = serializeHeader(out);
  const parts = [header, ...video.parts, ...audio.parts];
  onProgress?.(95);

  const blob = new Blob(parts, { type: 'video/mp4' });
  const blobUrl = URL.createObjectURL(blob);
  // 100 % не репортим: диапазон 96–100 принадлежит стадии saving/done в jobs.js.
  // Иначе прогресс откатывался 100 → 96 и контрол дёргался на стыке стадий.
  logInfo('mux', 'done', {
    sizeBytes: blob.size,
    headerBytes: header.byteLength,
    parts: parts.length,
    ms: Date.now() - startedAt,
  });
  return { blobUrl, sizeBytes: blob.size };
}

/**
 * Скачивает один muxed-поток и отдаёт как Blob (без mp4box).
 * noRange: поток тянется одним запросом без Range — ссылки клиента ANDROID
 * отдают 403 на повторные Range-запросы (AGENTS.md §8).
 * @param {{ url: string, contentLength?: number, noRange?: boolean }} payload
 * @param {{ signal?: AbortSignal, onProgress?: (progress: number) => void }} [options]
 * @returns {Promise<{ blobUrl: string, sizeBytes: number }>}
 */
export async function runFetch(payload, { signal, onProgress } = {}) {
  if (!payload?.url) throw new BroLoaderError(ERROR_CODES.NETWORK, 'нет ссылки на поток');
  const parts = [];
  const expectedBytes = payload.contentLength;
  const startedAt = Date.now();
  logInfo('fetch', 'start', { expectedBytes: expectedBytes ?? null, noRange: payload.noRange === true });
  const stream = payload.noRange === true
    ? fetchWhole({
        url: payload.url,
        expectedBytes,
        signal,
        onProgress: progressMapper(onProgress, 0, 95, expectedBytes),
      })
    : fetchStream({
        url: payload.url,
        expectedBytes,
        signal,
        onProgress: progressMapper(onProgress, 0, 95, expectedBytes),
      });

  for await (const buffer of stream) {
    if (signal?.aborted) throw abortError();
    parts.push(new Blob([buffer]));
  }

  const blob = new Blob(parts, { type: 'video/mp4' });
  const blobUrl = URL.createObjectURL(blob);
  // 96–100 % — за стадией saving/done (jobs.js): раннер кончается на 95,
  // чтобы прогресс задачи не откатывался назад (разбор лога 10.12, пункт 8).
  logInfo('fetch', 'done', {
    sizeBytes: blob.size,
    expectedBytes: expectedBytes ?? null,
    parts: parts.length,
    ms: Date.now() - startedAt,
  });
  return { blobUrl, sizeBytes: blob.size };
}
