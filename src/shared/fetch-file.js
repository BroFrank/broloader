// Загрузка медиа из googlevideo чанками Range (AGENTS.md §8.6).
// Один чанк — 1 МиБ: VISIONOS принимает любые диапазоны, а ANDROID-ссылки
// отдают 403 на повторные запросы, поэтому 1 МиБ — совместимый минимум.
// Сетевой сбой чанка повторяется с экспоненциальным backoff: одна transient-ошибка
// больше не рвёт трёхминутную загрузку (разбор лога 10.12, пункт 1).
import { BroLoaderError, ERROR_CODES } from './errors.js';
import { logWarn } from './log.js';

const DEFAULT_CHUNK_BYTES = 1024 * 1024;
const MAX_CHUNKS = 4096;

// Первичная попытка + 3 повтора: 500 → 1000 → 2000 мс.
const CHUNK_ATTEMPTS = 4;
const CHUNK_BACKOFF_MS = 500;

function abortError() {
  return new BroLoaderError(ERROR_CODES.CANCELLED, 'загрузка отменена');
}

function isAbort(error, signal) {
  return Boolean(signal?.aborted) || error?.name === 'AbortError';
}

// Сетевые ошибки Chromium приходят без статуса («Failed to fetch»),
// поэтому в журнал идут имя ошибки, смещение и номер попытки.
function networkError(error, context) {
  return new BroLoaderError(ERROR_CODES.NETWORK, `медиа: ${error?.message ?? error}`, {
    ...context,
    errorName: error?.name ?? 'Error',
    message: String(error?.message ?? error).slice(0, 200),
  });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseContentRange(value) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(value ?? '').trim());
  if (!match) return null;
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: match[3] === '*' ? null : Number(match[3]),
  };
}

async function requestRange(url, start, end, signal, attempt) {
  let response;
  try {
    response = await fetch(url, {
      headers: { Range: `bytes=${start}-${end}` },
      credentials: 'omit',
      signal,
    });
  } catch (error) {
    if (isAbort(error, signal)) throw abortError();
    throw networkError(error, { offset: start, end, attempt, phase: 'request' });
  }

  if (response.status === 403 || response.status === 410) {
    throw new BroLoaderError(ERROR_CODES.FORBIDDEN, `медиа: HTTP ${response.status}`, {
      offset: start,
      end,
      attempt,
      status: response.status,
    });
  }
  if (response.status === 416) return { response, done: true };
  if (response.status !== 200 && response.status !== 206) {
    throw new BroLoaderError(ERROR_CODES.NETWORK, `медиа: HTTP ${response.status}`, {
      offset: start,
      end,
      attempt,
      status: response.status,
    });
  }
  return { response, done: false };
}

// Тело чанка читается в зоне повтора вместе с запросом: обрыв соединения
// в середине стрима проявляется как «Failed to fetch» на arrayBuffer() и
// обязан повторяться, иначе голый TypeError уходит в jobs.js как UNKNOWN.
async function readChunkBody(response, { start, end, attempt, signal }) {
  try {
    return await response.arrayBuffer();
  } catch (error) {
    if (isAbort(error, signal)) throw abortError();
    throw networkError(error, { offset: start, end, attempt, phase: 'body' });
  }
}

// Один чанк с повторами: FORBIDDEN (истёкшая ссылка) и отмена не повторяются —
// их разбирает jobs.js, остальные сетевые ошибки — здесь, с backoff.
async function requestChunk(url, start, end, signal, { maxAttempts, backoffMs }) {
  let attempt = 0;
  let lastError = null;
  while (attempt < maxAttempts) {
    attempt += 1;
    try {
      const { response, done } = await requestRange(url, start, end, signal, attempt);
      if (done) return { response, done: true, buffer: null };
      const buffer = await readChunkBody(response, { start, end, attempt, signal });
      return { response, done: false, buffer };
    } catch (error) {
      if (error?.code === ERROR_CODES.CANCELLED || error?.code === ERROR_CODES.FORBIDDEN) {
        throw error;
      }
      lastError = error;
      if (attempt >= maxAttempts) break;
      const waitMs = backoffMs * 2 ** (attempt - 1);
      logWarn('net', 'chunk_retry', {
        offset: start,
        end,
        attempt,
        waitMs,
        phase: error?.details?.phase ?? null,
        code: error?.code ?? null,
        status: error?.details?.status ?? null,
        errorName: error?.details?.errorName ?? null,
        message: error?.message ?? String(error ?? ''),
      });
      await sleep(waitMs, signal);
    }
  }
  throw lastError;
}

/**
 * Асинхронно отдаёт чанки потока. total = 0, пока сервер не сообщил размер.
 * @param {{
 *   url: string,
 *   expectedBytes?: number,
 *   signal?: AbortSignal,
 *   chunkSize?: number,
 *   maxAttempts?: number,
 *   backoffMs?: number,
 *   onProgress?: (value: { received: number, total: number }) => void,
 * }} options
 * @returns {AsyncGenerator<ArrayBuffer, { received: number, total: number }, void>}
 */
export async function* fetchStream({
  url,
  expectedBytes = 0,
  signal,
  chunkSize = DEFAULT_CHUNK_BYTES,
  maxAttempts = CHUNK_ATTEMPTS,
  backoffMs = CHUNK_BACKOFF_MS,
  onProgress,
}) {
  if (typeof url !== 'string' || !url) {
    throw new BroLoaderError(ERROR_CODES.NETWORK, 'нет ссылки на поток');
  }
  if (signal?.aborted) throw abortError();

  let total = Number(expectedBytes) > 0 ? Math.round(Number(expectedBytes)) : 0;
  let start = 0;
  let received = 0;

  for (let index = 0; index < MAX_CHUNKS; index += 1) {
    if (signal?.aborted) throw abortError();
    const requestEnd = total > 0 ? Math.min(start + chunkSize, total) - 1 : start + chunkSize - 1;
    const { response, done, buffer } = await requestChunk(url, start, requestEnd, signal, {
      maxAttempts,
      backoffMs,
    });
    if (done) break;

    const range = parseContentRange(response.headers.get('content-range'));
    if (range?.total) total = range.total;

    if (buffer.byteLength === 0) break;

    // Сервер может ответить 200 на Range и отдать весь файл.
    if (response.status === 200) {
      total = buffer.byteLength;
      received += buffer.byteLength;
      onProgress?.({ received, total });
      yield buffer;
      break;
    }

    const requested = requestEnd - start + 1;
    received += buffer.byteLength;
    onProgress?.({ received, total });
    yield buffer;
    start += buffer.byteLength;

    if (total > 0 && start >= total) break;
    if (buffer.byteLength < requested) break;
  }

  if (signal?.aborted) throw abortError();
  return { received, total };
}

// Буфер читателя может быть видом в общий пул — копируем, чтобы mp4box
// и Blob не столкнулись с переиспользованными байтами следующего read().
// Копия по индексам: view.slice() идёт через species (.constructor), а на
// Xray-виде чужого realm (Firefox, контент-скрипт) это падает — см. base64.js.
function toBuffer(view) {
  const length = view.length;
  const copy = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) copy[i] = view[i];
  return copy.buffer;
}

/**
 * Весь поток одним запросом без Range — для ссылок, которые отдают 403
 * на повторные Range-запросы (клиент ANDROID, AGENTS.md §8).
 * @param {{
 *   url: string,
 *   expectedBytes?: number,
 *   signal?: AbortSignal,
 *   onProgress?: (value: { received: number, total: number }) => void,
 * }} options
 * @returns {AsyncGenerator<ArrayBuffer, { received: number, total: number }, void>}
 */
export async function* fetchWhole({ url, expectedBytes = 0, signal, onProgress }) {
  if (typeof url !== 'string' || !url) {
    throw new BroLoaderError(ERROR_CODES.NETWORK, 'нет ссылки на поток');
  }
  if (signal?.aborted) throw abortError();

  let response;
  try {
    response = await fetch(url, { credentials: 'omit', signal });
  } catch (error) {
    if (isAbort(error, signal)) throw abortError();
    throw networkError(error, { offset: 0, whole: true });
  }

  if (response.status === 403 || response.status === 410) {
    throw new BroLoaderError(ERROR_CODES.FORBIDDEN, `медиа: HTTP ${response.status}`, {
      offset: 0,
      whole: true,
      status: response.status,
    });
  }
  if (!response.ok) {
    throw new BroLoaderError(ERROR_CODES.NETWORK, `медиа: HTTP ${response.status}`, {
      offset: 0,
      whole: true,
      status: response.status,
    });
  }

  const headerTotal = Number(response.headers.get('content-length'));
  let total = Number.isFinite(headerTotal) && headerTotal > 0 ? headerTotal : Math.round(Number(expectedBytes) || 0);
  let received = 0;

  if (!response.body) {
    let buffer;
    try {
      buffer = await response.arrayBuffer();
    } catch (error) {
      if (isAbort(error, signal)) throw abortError();
      throw networkError(error, { offset: 0, whole: true, phase: 'body' });
    }
    received = buffer.byteLength;
    onProgress?.({ received, total });
    yield buffer;
    if (signal?.aborted) throw abortError();
    return { received, total };
  }

  const reader = response.body.getReader();
  try {
    for (;;) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw abortError();
      }
      let part;
      try {
        part = await reader.read();
      } catch (error) {
        if (isAbort(error, signal)) throw abortError();
        throw networkError(error, { offset: received, whole: true });
      }
      if (part.done) break;
      const view = part.value;
      if (!view?.byteLength) continue;
      received += view.byteLength;
      onProgress?.({ received, total });
      yield toBuffer(view);
    }
  } finally {
    reader.releaseLock?.();
  }

  if (signal?.aborted) throw abortError();
  return { received, total };
}

/**
 * Собирает чанки в один ArrayBuffer (для decodeAudioData или muxed-blob).
 * @param {AsyncIterable<ArrayBuffer>} stream
 * @returns {Promise<Uint8Array>}
 */
export async function collectStream(stream) {
  const arrays = [];
  let total = 0;
  for await (const part of stream) {
    const bytes = new Uint8Array(part);
    arrays.push(bytes);
    total += bytes.byteLength;
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const bytes of arrays) {
    result.set(bytes, offset);
    offset += bytes.byteLength;
  }
  return result;
}