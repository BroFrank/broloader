// MP3 без ffmpeg: decodeAudioData → lamejs → staged-файл на диске (ADR-18, T9.5).
// Исполняется в content script страницы (page origin, ADR-19, T14.3): медиа
// тянет shared/fetch-file.js, Web Audio есть в контексте страницы, а готовые
// пачки кадров уходят в staged-мост (OPFS и blob:-URL ведёт фон/offscreen).
// Кадры уходят в файл пачками, весь MP3 в память не копится. Исключение — сам
// источник: decodeAudioData требует весь файл целиком, поэтому он живёт в памяти
// (ограничен лимитом 2 ч, MAX_MP3_DURATION_SEC).
import { MAX_MP3_DURATION_SEC } from '../shared/constants.js';
import { BroLoaderError, ERROR_CODES } from '../shared/errors.js';
import { logInfo } from '../shared/log.js';
import { lamejs } from '../vendor/lamejs/lame.all.js';
import { fetchStream, fetchWhole } from '../shared/fetch-file.js';
import { createLocalStaged } from './staging.js';

const SAMPLE_RATE = 44100;
const MP3_BLOCK = 1152; // кадр MPEG-1 Layer III
// Пачка кадров на одну запись: кадр при 192 kbps — всего ~600 Б, а пачка
// ограничивает пик памяти и число обращений к диску (как чанк 1 МиБ у fetch).
const MP3_BATCH_BYTES = 1024 * 1024;
// MIME итогового MP3: staged-файл из OPFS приходит без типа, а расширение
// запасного имени скачивания Chromium берёт из типа blob (troubleshooting §2).
const MP3_MIME = 'audio/mpeg';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function abortError() {
  return new BroLoaderError(ERROR_CODES.CANCELLED, 'загрузка отменена');
}

/**
 * Float32 [-1..1] → Int16.
 * @param {Float32Array} input
 */
export function floatTo16(input) {
  const output = new Int16Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, input[i]));
    output[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return output;
}

/**
 * Линейный ресемплинг на случай, если браузер не привёл частоту к 44,1 кГц.
 * @param {Float32Array} input
 * @param {number} from
 * @param {number} to
 */
export function resampleChannel(input, from, to) {
  if (!from || from === to) return input;
  const ratio = from / to;
  const length = Math.max(1, Math.round((input.length * to) / from));
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const position = i * ratio;
    const index = Math.floor(position);
    const fraction = position - index;
    const a = input[index] ?? 0;
    const b = input[index + 1] ?? a;
    output[i] = a + (b - a) * fraction;
  }
  return output;
}

async function decodeAudioBuffer(arrayBuffer) {
  const Offline = globalThis.OfflineAudioContext ?? globalThis.webkitOfflineAudioContext;
  if (Offline) {
    const context = new Offline(2, 1, SAMPLE_RATE);
    return context.decodeAudioData(arrayBuffer);
  }

  const Audio = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  if (!Audio) {
    throw new BroLoaderError(ERROR_CODES.MP3_FAILED, 'Web Audio недоступен');
  }
  const context = new Audio({ sampleRate: SAMPLE_RATE });
  try {
    return await context.decodeAudioData(arrayBuffer);
  } finally {
    try {
      await context.close?.();
    } catch {
      // контекст мог быть уже закрыт
    }
  }
}

// Экспортируется ради тестов: дублирование моно и ресемплинг 48→44,1 кГц
// (docs/media/mp3.md, кейсы «моно» и «48 кГц»).
export async function getStereoChannels(buffer) {
  if (!buffer || buffer.numberOfChannels < 1 || buffer.length < 1) {
    throw new BroLoaderError(ERROR_CODES.NO_AUDIO, 'в аудио нет выборок');
  }

  const originalLeft = buffer.getChannelData(0);
  let left = originalLeft;
  let right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : originalLeft;

  if (buffer.sampleRate !== SAMPLE_RATE) {
    left = resampleChannel(left, buffer.sampleRate, SAMPLE_RATE);
    right = right === originalLeft ? left : resampleChannel(right, buffer.sampleRate, SAMPLE_RATE);
  }
  return { left, right };
}

function joinFrames(frames) {
  const out = new Uint8Array(frames.reduce((sum, frame) => sum + frame.byteLength, 0));
  let offset = 0;
  for (const frame of frames) {
    out.set(frame, offset);
    offset += frame.byteLength;
  }
  return out;
}

// Источник для decodeAudioData всё равно живёт в памяти целиком (лимит 2 ч),
// но между чанками скачивания отдаём событийный цикл страницы (T14.3):
// длинный Range-поток не должен подвешивать плеер и скролл.
async function collectSource(stream, signal) {
  const parts = [];
  let total = 0;
  for await (const part of stream) {
    if (signal?.aborted) throw abortError();
    const bytes = part instanceof Uint8Array ? part : new Uint8Array(part);
    parts.push(bytes);
    total += bytes.byteLength;
    await tick();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const bytes of parts) {
    result.set(bytes, offset);
    offset += bytes.byteLength;
  }
  return result;
}

/**
 * Кодирует AudioBuffer в MP3. Кадры копятся пачкой и уходят в `write` целиком
 * (ADR-18): в памяти остаётся одна пачка, а не весь MP3. Без writer'а кадры
 * возвращаются массивом — тот же путь для тестов чистой логики.
 * @param {AudioBuffer} buffer
 * @param {number} bitrateKbps
 * @param {(progress: number) => void} [onProgress]
 * @param {AbortSignal} [signal]
 * @param {(batch: Uint8Array) => Promise<void> | void} [write] приёмник пачек кадров
 * @returns {Promise<{ bytes: number, chunks: Uint8Array[] }>} байт на выходе и
 *   кадры (пустой массив, если писался `write`)
 */
export async function encodeMp3(buffer, bitrateKbps, onProgress, signal, write) {
  const { left, right } = await getStereoChannels(buffer);
  const encoder = new lamejs.Mp3Encoder(2, SAMPLE_RATE, bitrateKbps);
  const chunks = [];
  const total = left.length;
  let frames = [];
  let frameBytes = 0;
  let bytes = 0;

  const flush = async () => {
    if (frames.length === 0) return;
    const batch = frames.length === 1 ? frames[0] : joinFrames(frames);
    frames = [];
    frameBytes = 0;
    if (write) {
      await write(batch);
      // Пачка — естественная граница отдачи цикла странице (T14.3).
      await tick();
    } else chunks.push(batch);
  };

  const emit = async (encoded) => {
    if (encoded.length === 0) return;
    // encodeBuffer отдаёт вид во внутренний буфер энкодера — нужна своя копия.
    const frame = new Uint8Array(encoded);
    frames.push(frame);
    frameBytes += frame.byteLength;
    bytes += frame.byteLength;
    if (frameBytes >= MP3_BATCH_BYTES) await flush();
  };

  for (let offset = 0; offset < total; offset += MP3_BLOCK) {
    if (signal?.aborted) throw abortError();
    const end = Math.min(total, offset + MP3_BLOCK);
    const leftChunk = floatTo16(left.subarray(offset, end));
    const rightChunk = right === left ? leftChunk : floatTo16(right.subarray(offset, end));
    await emit(encoder.encodeBuffer(leftChunk, rightChunk));
    if (offset % (MP3_BLOCK * 200) === 0) {
      onProgress?.(55 + (40 * offset) / Math.max(1, total));
      await tick();
    }
  }

  if (signal?.aborted) throw abortError();
  await emit(encoder.flush());
  await flush();
  return { bytes, chunks };
}

/**
 * Скачивает аудио-поток, декодирует и кодирует MP3. Результат пишется на диск
 * (ADR-18): кадры уходят в staged-файл пачками, весь MP3 в память не копится.
 * В памяти остаётся источник — decodeAudioData требует весь файл целиком
 * (это и держит лимит 2 ч, MAX_MP3_DURATION_SEC). Отмена и ошибка удаляют файл.
 * @param {{ jobId?: string, audio: { url: string, contentLength?: number, noRange?: boolean }, bitrateKbps: number, durationSec?: number }} payload
 * @param {{
 *   signal?: AbortSignal,
 *   onProgress?: (progress: number) => void,
 *   getRoot?: () => Promise<FileSystemDirectoryHandle>,
 *   staged?: { open: (name: string) => Promise<any> },
 * }} [options]
 * @returns {Promise<{ blobUrl: string, sizeBytes: number, key: string }>}
 */
export async function runMp3(payload, options = {}) {
  const { signal, onProgress } = options;
  const audio = payload?.audio;
  if (!audio?.url) throw new BroLoaderError(ERROR_CODES.NO_AUDIO, 'нет аудио-потока');
  // Защита второго рубежа: startJob уже отсекает сверхлимитные задачи,
  // но декодирование длинного потока всё равно ограничено памятью (T13.3).
  if (Number(payload.durationSec) > MAX_MP3_DURATION_SEC) {
    throw new BroLoaderError(ERROR_CODES.TOO_LONG, `длительность больше ${MAX_MP3_DURATION_SEC / 3600} ч`);
  }
  const bitrateKbps = Number(payload.bitrateKbps) || 192;
  const startedAt = Date.now();
  if (signal?.aborted) throw abortError();

  onProgress?.(0);
  logInfo('mp3', 'start', {
    bitrateKbps,
    contentLength: audio.contentLength ?? null,
  });
  const onBytes = ({ received, total }) => {
    const size = Number(total) || Number(audio.contentLength) || 0;
    if (size > 0) onProgress?.(Math.min(40, (40 * received) / size));
  };
  const streamParams = {
    url: audio.url,
    expectedBytes: audio.contentLength,
    noRange: audio.noRange === true,
    signal,
    onProgress: onBytes,
  };
  // Источник тянет сама страница (page origin), без моста фон→вкладка.
  const stream = audio.noRange === true ? fetchWhole(streamParams) : fetchStream(streamParams);
  const source = await collectSource(stream, signal);
  if (signal?.aborted) throw abortError();
  if (source.byteLength === 0) throw new BroLoaderError(ERROR_CODES.NO_AUDIO, 'пустой аудио-поток');
  onProgress?.(40);

  let buffer;
  try {
    buffer = await decodeAudioBuffer(source.buffer.slice(0));
  } catch (error) {
    if (signal?.aborted) throw abortError();
    throw new BroLoaderError(ERROR_CODES.MP3_FAILED, `decodeAudioData: ${error?.message ?? error}`);
  }
  onProgress?.(55);
  logInfo('mp3', 'decoded', {
    sourceBytes: source.byteLength,
    sampleRate: buffer.sampleRate,
    channels: buffer.numberOfChannels,
    durationSec: Math.round(buffer.duration * 10) / 10,
    ms: Date.now() - startedAt,
  });

  // Файл открывается здесь, а не на старте: пока идёт загрузка и декодирование,
  // на диске лежать нечему, и отмена на этих стадиях не оставляет сироты.
  const staged = options.staged ?? createLocalStaged({ getRoot: options.getRoot });
  const file = await staged.open(payload.jobId ?? 'mp3');
  try {
    const encoded = await encodeMp3(buffer, bitrateKbps, onProgress, signal, (batch) => file.write(batch));
    onProgress?.(95);
    const result = await file.finish({ mimeType: MP3_MIME });
    await file.release?.();
    // 96–100 % — за стадией saving/done (jobs.js), раннер кончается на 95
    // (разбор лога 10.12, пункт 8).
    logInfo('mp3', 'done', {
      bitrateKbps,
      sizeBytes: result.sizeBytes,
      encodedBytes: encoded.bytes,
      batches: result.sizeBytes > 0 ? Math.ceil(result.sizeBytes / MP3_BATCH_BYTES) : 0,
      key: result.key,
      ms: Date.now() - startedAt,
    });
    return result;
  } catch (error) {
    // Отмена или сбой: файл убираем, на диске ничего не остаётся.
    await file.cancel();
    throw error;
  }
}
