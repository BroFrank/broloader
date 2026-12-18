// Склейка MP4 без перекодирования: mp4box.js, фрагментированный вывод
// с moov в начале (faststart). Работает в offscreen (Chrome) и background page (Firefox).
// Результат пишется на диск (ADR-18, T9.4): батчи и чанки идут сразу в файл
// OPFS, весь файл в память не поднимается ни на одной стадии.
import { createFile, DataStream } from 'mp4box';
import { BroLoaderError, ERROR_CODES } from '../shared/errors.js';
import { logInfo, logWarn } from '../shared/log.js';
import { fetchStream, fetchWhole } from './fetch-file.js';
import { openStagedFile, removeStagedFile } from './staging.js';

const BATCH_SAMPLES = 256;
const BATCH_BYTES = 1024 * 1024;
// MIME итогового MP4 (mux и muxed itag 18): staged-файл из OPFS приходит без
// типа, а расширение запасного имени скачивания Chromium берёт из типа blob
// (когда filename теряется внутри downloads, troubleshooting §2).
const VIDEO_MIME = 'video/mp4';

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
// Батч (moof+mdat) уходит в writer — staged-файл на диске; в памяти остаётся
// только текущий батч. Записи сериализуются цепочкой: цикл ingest ждёт drained()
// после каждого appendBuffer, поэтому очередь не глубже одного буфера.
// Экспортируется ради тестов (как progressMapper).
export function createSink(out, trackId, write) {
  const trak = out.getTrackById(trackId);
  let batch = [];
  let batchBytes = 0;
  let chain = Promise.resolve();
  let batches = 0;
  let bytesWritten = 0;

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

    const bytes = new Uint8Array(moofBytes.byteLength + 8 + data.byteLength);
    bytes.set(moofBytes, 0);
    bytes.set(header, moofBytes.byteLength);
    bytes.set(data, moofBytes.byteLength + 8);

    batches += 1;
    bytesWritten += bytes.byteLength;
    const next = chain.then(() => write(bytes));
    // Запись в очереди может так и не быть дожидана (отмена посреди ingest'а) —
    // страховка от unhandled rejection; ждущие видят ошибку через drained()/finish().
    next.catch(() => {});
    chain = next;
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
    /** Ждёт записи всех накопленных батчей на диск. */
    drained() {
      return chain;
    },
    /** Дописывает последний батч и ждёт всю цепочку: { batches, bytes }. */
    finish() {
      flush();
      return chain.then(() => ({ batches, bytes: bytesWritten }));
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
  writer,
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
    sink = createSink(out, outputTrackId, writer);
    // Батчи по BATCH_SAMPLES, а не Number.MAX_SAFE_INTEGER: с максимумом
    // mp4box копит sample.data всего трека и отдаёт единственный onSamples
    // в конце — линейный рост памяти ~1× файла (T13.3). С батчем пачка
    // освобождается releaseUsedSamples'ом сразу после onSamples.
    input.setExtractionOptions(track.id, null, { nbSamples: BATCH_SAMPLES });
    input.start();
  };

  input.onSamples = (id, user, samples) => {
    if (!sink || samples.length === 0) return;
    sink.add(samples);
    // Данные скопированы в sink — выборки пачки освобождаются сразу,
    // сверх текущей пачки в mp4box ничего не копится.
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
    // Сырые буферы больше не нужны: getSample помечает прочитанное, mp4box
    // сам чистит буферы в конце каждого appendBuffer; явный вызов — страховка.
    input.stream.cleanBuffers?.();
    if (failure) throw failure;
    // Ждём запись батчей на диск: очередь не глубже одного буфера,
    // память освобождается раньше (T9.4).
    await sink?.drained?.();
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
  const stats = await sink.finish();
  return { ...stats, bytesReceived };
}

// ftyp+moov — заголовок готового файла. moov ссылается на выборки, поэтому
// сериализуется только после ingest'а обоих потоков: faststart достигается
// копированием (заголовок → начало финального файла, payload → следом).
// Экспортируется ради тестов (генерация входных стримов).
export function serializeHeader(out) {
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

// Копия payload-файла в финальный: blob:-URL → body reader → write чанками.
// Потоковый fetch blob:-URL из OPFS проверен в обоих браузерах (T9.2), поэтому
// весь файл в память не поднимается. Отмена и сбой — ошибкой раннера,
// временные файлы убирает catch в runMux.
async function copyStagedFile(staged, write, signal) {
  const source = await staged.finish();
  try {
    let response;
    try {
      response = await fetch(source.blobUrl, { signal });
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw abortError();
      throw new BroLoaderError(ERROR_CODES.MUX_FAILED, `копия: ${error?.message ?? error}`, {
        phase: 'copy',
        key: source.key,
      });
    }
    if (!response.ok) {
      throw new BroLoaderError(ERROR_CODES.MUX_FAILED, `копия: HTTP ${response.status}`, {
        phase: 'copy',
        status: response.status,
      });
    }
    const reader = response.body?.getReader?.();
    if (!reader) {
      throw new BroLoaderError(ERROR_CODES.MUX_FAILED, 'копия: нет потока тела', { phase: 'copy' });
    }

    let copied = 0;
    try {
      for (;;) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw abortError();
        }
        const part = await reader.read();
        if (part.done) break;
        const view = part.value;
        if (!view?.byteLength) continue;
        await write(view);
        copied += view.byteLength;
      }
    } finally {
      reader.releaseLock?.();
    }

    if (copied !== source.sizeBytes) {
      throw new BroLoaderError(
        ERROR_CODES.MUX_FAILED,
        `копия: размер не совпал: ${copied} != ${source.sizeBytes}`,
        { phase: 'copy', copied, expected: source.sizeBytes },
      );
    }
    return source;
  } catch (error) {
    // Копия не удалась: blob:-URL payload'а больше не нужен (файл убирает
    // catch в runMux), иначе URL держал бы файл до конца жизни документа.
    try {
      URL.revokeObjectURL(source.blobUrl);
    } catch {
      // уже отозван
    }
    throw error;
  }
}

/**
 * Скачивает video+audio и склеивает их в MP4. Результат пишется на диск (ADR-18):
 * батчи (moof+mdat) идут сразу в payload-файл; заголовок (ftyp+moov) сериализуется
 * в конце, а payload потоково копируется в финальный файл — faststart сохранён,
 * весь файл в память не накапливается. Отмена и ошибка удаляют staged-файлы.
 * @param {{
 *   jobId?: string,
 *   video: { url: string, contentLength?: number, noRange?: boolean },
 *   audio: { url: string, contentLength?: number, noRange?: boolean },
 * }} payload
 * @param {{
 *   signal?: AbortSignal,
 *   onProgress?: (progress: number) => void,
 *   getRoot?: () => Promise<FileSystemDirectoryHandle>,
 * }} [options]
 * @returns {Promise<{ blobUrl: string, sizeBytes: number, key: string }>}
 */
export async function runMux(payload, { signal, onProgress, getRoot } = {}) {
  if (!payload?.video?.url || !payload?.audio?.url) {
    throw new BroLoaderError(ERROR_CODES.NO_FORMATS, 'нет потоков для склейки');
  }
  if (signal?.aborted) throw abortError();

  const jobId = payload.jobId ?? 'mux';
  const payloadFile = await openStagedFile(`${jobId}-payload`, { getRoot });
  let finalFile = null;

  try {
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
      writer: (bytes) => payloadFile.write(bytes),
      onBytes: progressMapper(onProgress, 0, 50, payload.video.contentLength),
    });
    onProgress?.(50);
    logInfo('mux', 'stream_done', {
      kind: 'video',
      expected: payload.video.contentLength ?? null,
      received: video.bytesReceived,
      batches: video.batches,
      bytes: video.bytes,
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
      writer: (bytes) => payloadFile.write(bytes),
      onBytes: progressMapper(onProgress, 50, 75, payload.audio.contentLength),
    });
    onProgress?.(75);
    logInfo('mux', 'stream_done', {
      kind: 'audio',
      expected: payload.audio.contentLength ?? null,
      received: audio.bytesReceived,
      batches: audio.batches,
      bytes: audio.bytes,
      ms: Date.now() - startedAt,
    });

    const header = serializeHeader(out);
    onProgress?.(95);

    finalFile = await openStagedFile(jobId, { getRoot });
    await finalFile.write(header);
    const source = await copyStagedFile(payloadFile, (bytes) => finalFile.write(bytes), signal);

    // Payload отработал: освобождаем blob:-URL и файл (best-effort — сироту
    // подберёт prune при старте фона, T9.6).
    try {
      URL.revokeObjectURL(source.blobUrl);
    } catch {
      // уже отозван
    }
    await removeStagedFile(source.key, { getRoot }).catch((error) => {
      logWarn('mux', 'payload_remove_failed', {
        key: source.key,
        message: String(error?.message ?? error),
      });
    });

    // 100 % не репортим: диапазон 96–100 принадлежит стадии saving/done в jobs.js.
    // Иначе прогресс откатывался 100 → 96 и контрол дёргался на стыке стадий.
    const result = await finalFile.finish({ mimeType: VIDEO_MIME });
    logInfo('mux', 'done', {
      sizeBytes: result.sizeBytes,
      headerBytes: header.byteLength,
      payloadBytes: source.sizeBytes,
      ms: Date.now() - startedAt,
    });
    return result;
  } catch (error) {
    // Отмена или ошибка: временные файлы убираем, на диске ничего не остаётся.
    if (finalFile) await finalFile.cancel();
    await payloadFile.cancel();
    throw error;
  }
}

/**
 * Скачивает один muxed-поток и пишет его на диск (staging) чанками, без mp4box.
 * Отмена и ошибка удаляют staged-файл.
 * noRange: поток тянется одним запросом без Range — ссылки клиента ANDROID
 * отдают 403 на повторные Range-запросы (AGENTS.md §8).
 * @param {{ jobId?: string, url: string, contentLength?: number, noRange?: boolean }} payload
 * @param {{
 *   signal?: AbortSignal,
 *   onProgress?: (progress: number) => void,
 *   getRoot?: () => Promise<FileSystemDirectoryHandle>,
 * }} [options]
 * @returns {Promise<{ blobUrl: string, sizeBytes: number, key: string }>}
 */
export async function runFetch(payload, { signal, onProgress, getRoot } = {}) {
  if (!payload?.url) throw new BroLoaderError(ERROR_CODES.NETWORK, 'нет ссылки на поток');
  const staged = await openStagedFile(payload.jobId ?? 'fetch', { getRoot });
  const expectedBytes = payload.contentLength;
  const startedAt = Date.now();
  let chunks = 0;
  logInfo('fetch', 'start', {
    expectedBytes: expectedBytes ?? null,
    noRange: payload.noRange === true,
  });

  try {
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
      // Чанк 1 МиБ уходит сразу на диск: в памяти остаётся только текущий чанк.
      await staged.write(buffer);
      chunks += 1;
    }

    const result = await staged.finish({ mimeType: VIDEO_MIME });
    // 96–100 % — за стадией saving/done (jobs.js): раннер кончается на 95,
    // чтобы прогресс задачи не откатывался назад (разбор лога 10.12, пункт 8).
    logInfo('fetch', 'done', {
      sizeBytes: result.sizeBytes,
      expectedBytes: expectedBytes ?? null,
      chunks,
      ms: Date.now() - startedAt,
    });
    return result;
  } catch (error) {
    await staged.cancel();
    throw error;
  }
}
