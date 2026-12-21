// Медиа-транспорт на стороне страницы (ADR-19, T14.2): реестр открытых
// потоков и обработчики MEDIA_OPEN/MEDIA_CHUNK/MEDIA_ABORT. Основной пайплайн
// T14.3 (content/pipeline.js) тянет googlevideo напрямую через
// shared/fetch-file.js; этот мост сохранён совместимым транспортным слоем.
// Range-запросы с origin youtube.com проходят без CORS-претензий, чанк 1 МиБ
// с повторами остаётся контрактом транспорта.
//
// Модель — pull: MEDIA_OPEN создаёт генератор и доводит его до первого
// yield (fetch стартовал, заголовки и первый чанк пришли), каждый MEDIA_CHUNK
// просит ровно один следующий чанк. Так сохраняется backpressure: мост
// дёргает вкладку темпом, с которым успевает потребитель.
//
// Реестр переживает SPA-навигацию: контент-скрипт живёт в том же документе,
// а стримы умрут вместе с ним на pagehide — расцеплять их на yt-navigate-start
// не нужно (отменённый стрим всё равно добьёт MEDIA_ABORT от моста).
import { MESSAGE } from '../../../shared/constants.js';
import { bufferToBase64 } from '../../../shared/base64.js';
import { BroLoaderError, ERROR_CODES } from '../../../shared/errors.js';
import { logInfo } from '../../../shared/log.js';
import { fetchStream, fetchWhole } from '../../../shared/fetch-file.js';

// streamId → { generator, controller, received, total }.
const streams = new Map();

let sequence = 0;

/**
 * Открывает поток: создаёт генератор транспорта и доводит его до первого чанка.
 * Пустой поток (done сразу) в реестр не попадает.
 * @param {{ streamId?: string, url?: string, expectedBytes?: number, noRange?: boolean }} payload
 */
export async function openStream(payload) {
  const streamId = String(payload?.streamId ?? `st-${++sequence}`);
  const url = String(payload?.url ?? '');
  const expectedBytes = Number(payload?.expectedBytes) || 0;
  const noRange = payload?.noRange === true;

  const entry = {
    generator: null,
    controller: new AbortController(),
    received: 0,
    total: 0,
  };
  const onProgress = ({ received, total }) => {
    entry.received = received;
    entry.total = total;
  };
  const options = { url, expectedBytes, signal: entry.controller.signal, onProgress };
  entry.generator = noRange ? fetchWhole(options) : fetchStream(options);

  const first = await entry.generator.next();
  if (first.done) {
    return { chunk: null, received: entry.received, total: entry.total, done: true };
  }

  streams.set(streamId, entry);
  // Первый чанк пришёл со страницы — прямое свидетельство для журнала и
  // отчёта: транспорт действительно в контент-скрипте, а не в фоне.
  logInfo('net', 'stream_open', {
    streamId,
    noRange,
    expectedBytes: expectedBytes || null,
    firstChunk: first.value?.byteLength ?? 0,
    received: entry.received,
    total: entry.total,
  });

  return {
    chunk: bufferToBase64(first.value),
    received: entry.received,
    total: entry.total,
    done: false,
  };
}

/**
 * Один следующий чанк. Нет стрима в реестре — NO_RECEIVER: вкладка могла
 * перезагрузиться, и повторять запрос бессмысленно (мост рвёт задачу).
 * @param {{ streamId?: string }} payload
 */
export async function nextChunk(payload) {
  const streamId = String(payload?.streamId ?? '');
  const entry = streams.get(streamId);
  if (!entry) {
    throw new BroLoaderError(ERROR_CODES.NO_RECEIVER, `поток ${streamId || '?'} не найден`);
  }

  let next;
  try {
    next = await entry.generator.next();
  } catch (error) {
    // Сбой транспорта (FORBIDDEN, сетевая ошибка после повторов, отмена):
    // стрим больше не нужен — убираем из реестра, ошибку несёт мост.
    streams.delete(streamId);
    throw error;
  }

  if (next.done) {
    streams.delete(streamId);
    logInfo('net', 'stream_done', {
      streamId,
      received: entry.received,
      total: entry.total,
    });
    return { chunk: null, received: entry.received, total: entry.total, done: true };
  }

  return {
    chunk: bufferToBase64(next.value),
    received: entry.received,
    total: entry.total,
    done: false,
  };
}

/**
 * Отменяет стрим: убирает из реестра и рвёт fetch. Ответ fire-and-forget —
 * мост шлёт ABORT в finally и ответа не ждёт.
 * @param {{ streamId?: string }} payload
 */
export async function abortStream(payload) {
  const streamId = String(payload?.streamId ?? '');
  const entry = streams.get(streamId);
  if (!entry) return { aborted: false };
  streams.delete(streamId);
  entry.controller.abort();
  return { aborted: true };
}

/** Сколько стримов открыто (для тестов и диагностики). */
export function streamCount() {
  return streams.size;
}