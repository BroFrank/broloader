// Загрузка медиа из googlevideo чанками Range (AGENTS.md §8.6).
// Один чанк — 1 МиБ: VISIONOS принимает любые диапазоны, а ANDROID-ссылки
// отдают 403 на повторные запросы, поэтому 1 МиБ — совместимый минимум.
// Сетевой сбой или зависание текущего чанка повторяется с ограниченным
// экспоненциальным backoff и таймаутом на попытку: один не прошедший пакет
// не должен ронять всю загрузку и не должен снижать выбранное качество.
import { BroLoaderError, ERROR_CODES } from './errors.js';
import { logWarn } from './log.js';

const DEFAULT_CHUNK_BYTES = 1024 * 1024;
// 4096 чанков по 1 МиБ = 4 ГиБ: запас под видео 2,5 ГиБ (2560 чанков).
const MAX_CHUNKS = 4096;

// Бюджет повторов одного чанка: 8 попыток с ограниченным backoff. Раньше
// было 4 попытки за ~3,5 с без таймаута на запрос — зависший на 30 с запрос
// тратил попытку, а после четвёртой ронял весь fetchStream.
const CHUNK_ATTEMPTS = 8;
const CHUNK_BACKOFF_MS = 250;
const CHUNK_MAX_BACKOFF_MS = 1000;
// Таймаут одной попытки (запрос + чтение тела чанка): меньше сторожа задачи
// (25 с), чтобы зависший запрос успел повториться, а не ждал 30 с.
const CHUNK_TIMEOUT_MS = 15_000;

function abortError() {
  return new BroLoaderError(ERROR_CODES.CANCELLED, 'загрузка отменена');
}

function timeoutError({ offset = 0, end = null, attempt, phase, timeoutMs, whole = false }) {
  return new BroLoaderError(ERROR_CODES.TIMEOUT, `медиа: таймаут ${timeoutMs} мс`, {
    offset,
    end,
    attempt,
    phase,
    timeoutMs,
    ...(whole ? { whole: true } : {}),
  });
}

function isAbort(error, callerSignal, attemptSignal = null) {
  if (callerSignal?.aborted) return true;
  // Таймаут прерывает наш attempt-контроллер: это не отмена пользователя,
  // ошибку с phase/attempt формирует внешний таймер попытки.
  if (attemptSignal?.aborted) return false;
  return error?.name === 'AbortError';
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
  if (!(ms > 0)) {
    if (signal?.aborted) return Promise.reject(abortError());
    return Promise.resolve();
  }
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

function backoffDelay(attempt, backoffMs, maxBackoffMs) {
  const base = Number(backoffMs) > 0 ? Number(backoffMs) : 0;
  if (base === 0) return 0;
  const delay = base * 2 ** Math.max(0, attempt - 1);
  const cap = Number(maxBackoffMs) > 0 ? Number(maxBackoffMs) : Infinity;
  return Math.min(delay, cap);
}

/**
 * Гоняет одну попытку с отдельным AbortController и таймером. Таймер
 * прерывает и сам запрос/чтение, и промис (даже если fetch не слушает
 * signal), поэтому зависание не держит задачу дольше timeoutMs.
 * @template T
 * @param {AbortSignal|undefined} callerSignal внешняя отмена
 * @param {number} timeoutMs
 * @param {() => Error} makeTimeoutError
 * @param {(signal: AbortSignal) => Promise<T>} task
 * @param {AbortController} [controller]
 * @returns {Promise<T>}
 */
function runAttempt(callerSignal, timeoutMs, makeTimeoutError, task, controller = new AbortController()) {
  if (callerSignal?.aborted) {
    controller.abort();
    return Promise.reject(abortError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      callerSignal?.removeEventListener('abort', onCallerAbort);
    };
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      settle(value);
    };
    function onCallerAbort() {
      controller.abort();
      finish(reject, abortError());
    }
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    if (Number(timeoutMs) > 0) {
      timer = setTimeout(() => {
        controller.abort();
        finish(reject, makeTimeoutError());
      }, timeoutMs);
    }
    Promise.resolve()
      .then(() => task(controller.signal))
      .then(
        (value) => finish(resolve, value),
        (error) => {
          if (callerSignal?.aborted) finish(reject, abortError());
          else finish(reject, error);
        },
      );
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

async function requestRange(url, start, end, { callerSignal, attemptSignal, attempt }) {
  let response;
  try {
    response = await fetch(url, {
      headers: { Range: `bytes=${start}-${end}` },
      credentials: 'omit',
      signal: attemptSignal,
    });
  } catch (error) {
    if (isAbort(error, callerSignal, attemptSignal)) throw abortError();
    throw networkError(error, { offset: start, end, attempt, phase: 'request' });
  }

  if (response.status === 403 || response.status === 410) {
    throw new BroLoaderError(ERROR_CODES.FORBIDDEN, `медиа: HTTP ${response.status}`, {
      offset: start,
      end,
      attempt,
      phase: 'request',
      status: response.status,
    });
  }
  if (response.status === 416) return { response, done: true };
  if (response.status !== 200 && response.status !== 206) {
    throw new BroLoaderError(ERROR_CODES.NETWORK, `медиа: HTTP ${response.status}`, {
      offset: start,
      end,
      attempt,
      phase: 'request',
      status: response.status,
    });
  }
  return { response, done: false };
}

// Тело чанка читается в зоне повтора вместе с запросом: обрыв соединения
// в середине стрима проявляется как «Failed to fetch» на arrayBuffer() и
// обязан повторяться, иначе голый TypeError уходит в jobs.js как UNKNOWN.
async function readChunkBody(response, { start, end, attempt, callerSignal, attemptSignal }) {
  try {
    return await response.arrayBuffer();
  } catch (error) {
    if (isAbort(error, callerSignal, attemptSignal)) throw abortError();
    throw networkError(error, { offset: start, end, attempt, phase: 'body' });
  }
}

// Один чанк с повторами: FORBIDDEN (истёкшая ссылка) и отмена не повторяются —
// их разбирает jobs.js, остальные сетевые ошибки/таймауты — здесь, с backoff.
async function requestChunk(
  url,
  start,
  end,
  signal,
  { maxAttempts, backoffMs, maxBackoffMs, timeoutMs },
) {
  let attempt = 0;
  let lastError = null;
  while (attempt < maxAttempts) {
    attempt += 1;
    let phase = 'request';
    try {
      return await runAttempt(
        signal,
        timeoutMs,
        () => timeoutError({ offset: start, end, attempt, phase, timeoutMs }),
        async (attemptSignal) => {
          const { response, done } = await requestRange(url, start, end, {
            callerSignal: signal,
            attemptSignal,
            attempt,
          });
          if (done) return { response, done: true, buffer: null };
          phase = 'body';
          const buffer = await readChunkBody(response, {
            start,
            end,
            attempt,
            callerSignal: signal,
            attemptSignal,
          });
          return { response, done: false, buffer };
        },
      );
    } catch (error) {
      if (error?.code === ERROR_CODES.CANCELLED || error?.code === ERROR_CODES.FORBIDDEN) {
        throw error;
      }
      lastError = error;
      if (attempt >= maxAttempts) break;
      const waitMs = backoffDelay(attempt, backoffMs, maxBackoffMs);
      logWarn('net', 'chunk_retry', {
        offset: start,
        end,
        attempt,
        waitMs,
        phase: error?.details?.phase ?? null,
        code: error?.code ?? null,
        status: error?.details?.status ?? null,
        errorName: error?.details?.errorName ?? null,
        timeoutMs: error?.code === ERROR_CODES.TIMEOUT ? (error?.details?.timeoutMs ?? timeoutMs) : null,
        message: error?.message ?? String(error ?? ''),
      });
      await sleep(waitMs, signal);
    }
  }
  throw lastError;
}

/**
 * Асинхронно отдаёт чанки потока. total = 0, пока сервер не сообщил размер.
 * Повторяется именно текущий чанк: уже принятые чанки и прогресс не теряются.
 * @param {{
 *   url: string,
 *   expectedBytes?: number,
 *   signal?: AbortSignal,
 *   chunkSize?: number,
 *   maxAttempts?: number,
 *   backoffMs?: number,
 *   maxBackoffMs?: number,
 *   timeoutMs?: number,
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
  maxBackoffMs = CHUNK_MAX_BACKOFF_MS,
  timeoutMs = CHUNK_TIMEOUT_MS,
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
      maxAttempts: Math.max(1, Number(maxAttempts) || CHUNK_ATTEMPTS),
      backoffMs,
      maxBackoffMs,
      timeoutMs,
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

// Отмена читателя не должна ждать вечно: таймаут уже сработал, а зависший
// source.cancel() не имеет права удержать пайплайн или отменить повтор.
function cancelReader(reader) {
  try {
    const pending = reader.cancel?.();
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch {
    // Читатель уже закрыт/заблокирован — освобождение ниже всё равно попробуем.
  }
}

/**
 * Весь поток одним запросом без Range — для ссылок, которые отдают 403
 * на повторные Range-запросы (клиент ANDROID, AGENTS.md §8).
 * Таймаут стоит на запрос и на каждое чтение тела; до первого байта
 * попытка повторяется, после начала потока (его нельзя переиграть без
 * дублей) ошибка с phase/offset уходит наверх.
 * @param {{
 *   url: string,
 *   expectedBytes?: number,
 *   signal?: AbortSignal,
 *   maxAttempts?: number,
 *   backoffMs?: number,
 *   maxBackoffMs?: number,
 *   timeoutMs?: number,
 *   onProgress?: (value: { received: number, total: number }) => void,
 * }} options
 * @returns {AsyncGenerator<ArrayBuffer, { received: number, total: number }, void>}
 */
export async function* fetchWhole({
  url,
  expectedBytes = 0,
  signal,
  maxAttempts = CHUNK_ATTEMPTS,
  backoffMs = CHUNK_BACKOFF_MS,
  maxBackoffMs = CHUNK_MAX_BACKOFF_MS,
  timeoutMs = CHUNK_TIMEOUT_MS,
  onProgress,
}) {
  if (typeof url !== 'string' || !url) {
    throw new BroLoaderError(ERROR_CODES.NETWORK, 'нет ссылки на поток');
  }
  if (signal?.aborted) throw abortError();

  const attempts = Math.max(1, Number(maxAttempts) || CHUNK_ATTEMPTS);
  let attempt = 0;
  let total = Math.round(Number(expectedBytes) || 0);
  let received = 0;

  while (attempt < attempts) {
    attempt += 1;
    const controller = new AbortController();
    let reader = null;
    try {
      const response = await runAttempt(
        signal,
        timeoutMs,
        () => timeoutError({ offset: 0, attempt, phase: 'request', timeoutMs, whole: true }),
        async (attemptSignal) => {
          let raw;
          try {
            raw = await fetch(url, { credentials: 'omit', signal: attemptSignal });
          } catch (error) {
            if (isAbort(error, signal, attemptSignal)) throw abortError();
            throw networkError(error, { offset: 0, attempt, phase: 'request', whole: true });
          }
          if (raw.status === 403 || raw.status === 410) {
            throw new BroLoaderError(ERROR_CODES.FORBIDDEN, `медиа: HTTP ${raw.status}`, {
              offset: 0,
              attempt,
              phase: 'request',
              whole: true,
              status: raw.status,
            });
          }
          if (!raw.ok) {
            throw new BroLoaderError(ERROR_CODES.NETWORK, `медиа: HTTP ${raw.status}`, {
              offset: 0,
              attempt,
              phase: 'request',
              whole: true,
              status: raw.status,
            });
          }
          return raw;
        },
        controller,
      );

      const headerTotal = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(headerTotal) && headerTotal > 0) total = headerTotal;

      if (!response.body) {
        const buffer = await runAttempt(
          signal,
          timeoutMs,
          () => timeoutError({ offset: 0, attempt, phase: 'body', timeoutMs, whole: true }),
          async (attemptSignal) => {
            try {
              return await response.arrayBuffer();
            } catch (error) {
              if (isAbort(error, signal, attemptSignal)) throw abortError();
              throw networkError(error, { offset: 0, attempt, phase: 'body', whole: true });
            }
          },
          controller,
        );
        received = buffer.byteLength;
        onProgress?.({ received, total });
        yield buffer;
        if (signal?.aborted) throw abortError();
        return { received, total };
      }

      reader = response.body.getReader();
      for (;;) {
        if (signal?.aborted) {
          cancelReader(reader);
          throw abortError();
        }
        let part;
        try {
          part = await runAttempt(
            signal,
            timeoutMs,
            () => timeoutError({ offset: received, attempt, phase: 'body', timeoutMs, whole: true }),
            () => reader.read(),
            controller,
          );
        } catch (error) {
          if (isAbort(error, signal)) throw abortError();
          throw error;
        }
        if (part.done) break;
        const view = part.value;
        if (!view?.byteLength) continue;
        received += view.byteLength;
        onProgress?.({ received, total });
        yield toBuffer(view);
      }

      if (signal?.aborted) throw abortError();
      return { received, total };
    } catch (error) {
      if (error?.code === ERROR_CODES.CANCELLED || error?.code === ERROR_CODES.FORBIDDEN) {
        if (reader) cancelReader(reader);
        throw error;
      }
      if (reader) cancelReader(reader);
      // После выдачи байтов поток нельзя переиграть без дублей: отдаём
      // ошибку с offset/phase наверх, не начиная файл заново.
      if (received > 0) throw error;
      if (attempt >= attempts) throw error;
      const waitMs = backoffDelay(attempt, backoffMs, maxBackoffMs);
      logWarn('net', 'chunk_retry', {
        offset: 0,
        whole: true,
        attempt,
        waitMs,
        phase: error?.details?.phase ?? null,
        code: error?.code ?? null,
        status: error?.details?.status ?? null,
        errorName: error?.details?.errorName ?? null,
        timeoutMs: error?.code === ERROR_CODES.TIMEOUT ? (error?.details?.timeoutMs ?? timeoutMs) : null,
        message: error?.message ?? String(error ?? ''),
      });
      await sleep(waitMs, signal);
    } finally {
      // Зависший read() мог не отпустить lock после таймаута — не даём
      // releaseLock замаскировать исходную ошибку повтора.
      try {
        reader?.releaseLock?.();
      } catch {
        // lock остаётся у отменённого потока, который уже не используется.
      }
    }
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
