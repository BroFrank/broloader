// MP3 без ffmpeg: decodeAudioData → lamejs → Blob (AGENTS.md §9.2, PLAN.md фаза 6).
// Работает в offscreen (Chrome) или background page (Firefox), где есть Web Audio.
import { MAX_MP3_DURATION_SEC } from '../shared/constants.js';
import { BroLoaderError, ERROR_CODES } from '../shared/errors.js';
import { logInfo } from '../shared/log.js';
import { lamejs } from '../vendor/lamejs/lame.all.js';
import { collectStream, fetchStream, fetchWhole } from './fetch-file.js';

const SAMPLE_RATE = 44100;
const MP3_BLOCK = 1152; // кадр MPEG-1 Layer III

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
// (PLAN.md фаза 6, кейсы «моно» и «48 кГц»).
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

/**
 * Кодирует AudioBuffer в MP3.
 * @param {AudioBuffer} buffer
 * @param {number} bitrateKbps
 * @param {(progress: number) => void} [onProgress]
 * @param {AbortSignal} [signal]
 * @returns {Promise<Uint8Array[]>}
 */
export async function encodeMp3(buffer, bitrateKbps, onProgress, signal) {
  const { left, right } = await getStereoChannels(buffer);
  const encoder = new lamejs.Mp3Encoder(2, SAMPLE_RATE, bitrateKbps);
  const chunks = [];
  const total = left.length;

  for (let offset = 0; offset < total; offset += MP3_BLOCK) {
    if (signal?.aborted) throw abortError();
    const end = Math.min(total, offset + MP3_BLOCK);
    const leftChunk = floatTo16(left.subarray(offset, end));
    const rightChunk = right === left ? leftChunk : floatTo16(right.subarray(offset, end));
    const encoded = encoder.encodeBuffer(leftChunk, rightChunk);
    if (encoded.length > 0) chunks.push(new Uint8Array(encoded));
    if (offset % (MP3_BLOCK * 200) === 0) {
      onProgress?.(55 + (40 * offset) / Math.max(1, total));
      await tick();
    }
  }

  if (signal?.aborted) throw abortError();
  const tail = encoder.flush();
  if (tail.length > 0) chunks.push(new Uint8Array(tail));
  return chunks;
}

/**
 * Скачивает аудио-поток, декодирует и кодирует MP3.
 * @param {{ audio: { url: string, contentLength?: number, noRange?: boolean }, bitrateKbps: number }} payload
 * @param {{ signal?: AbortSignal, onProgress?: (progress: number) => void }} [options]
 * @returns {Promise<{ blobUrl: string, sizeBytes: number }>}
 */
export async function runMp3(payload, { signal, onProgress } = {}) {
  const audio = payload?.audio;
  if (!audio?.url) throw new BroLoaderError(ERROR_CODES.NO_AUDIO, 'нет аудио-потока');
  // Защита второго рубежа: startJob уже отсекает сверхлимитные задачи,
  // но декодирование длинного потока роняет offscreen (разбор лога 10.12, пункт 6).
  if (Number(payload.durationSec) > MAX_MP3_DURATION_SEC) {
    throw new BroLoaderError(ERROR_CODES.TOO_LONG, `длительность больше ${MAX_MP3_DURATION_SEC / 3600} ч`);
  }
  const bitrateKbps = Number(payload.bitrateKbps) || 192;
  const startedAt = Date.now();

  onProgress?.(0);
  logInfo('mp3', 'start', {
    bitrateKbps,
    contentLength: audio.contentLength ?? null,
  });
  const onBytes = ({ received, total }) => {
    const size = Number(total) || Number(audio.contentLength) || 0;
    if (size > 0) onProgress?.(Math.min(40, (40 * received) / size));
  };
  const source = await collectStream(
    audio.noRange === true
      ? fetchWhole({ url: audio.url, expectedBytes: audio.contentLength, signal, onProgress: onBytes })
      : fetchStream({ url: audio.url, expectedBytes: audio.contentLength, signal, onProgress: onBytes }),
  );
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

  const chunks = await encodeMp3(buffer, bitrateKbps, onProgress, signal);
  onProgress?.(95);

  const blob = new Blob(chunks, { type: 'audio/mpeg' });
  const blobUrl = URL.createObjectURL(blob);
  // 96–100 % — за стадией saving/done (jobs.js), раннер кончается на 95
  // (разбор лога 10.12, пункт 8).
  logInfo('mp3', 'done', {
    bitrateKbps,
    sizeBytes: blob.size,
    chunks: chunks.length,
    ms: Date.now() - startedAt,
  });
  return { blobUrl, sizeBytes: blob.size };
}
