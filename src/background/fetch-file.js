// Загрузка медиа из googlevideo чанками Range (AGENTS.md §8.6, PLAN.md фаза 5).
// Один чанк — 1 МиБ: VISIONOS принимает любые диапазоны, а ANDROID-ссылки
// отдают 403 на повторные запросы, поэтому 1 МиБ — совместимый минимум.
import { BroLoaderError, ERROR_CODES } from '../shared/errors.js';

const DEFAULT_CHUNK_BYTES = 1024 * 1024;
const MAX_CHUNKS = 4096;

function parseContentRange(value) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(value ?? '').trim());
  if (!match) return null;
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: match[3] === '*' ? null : Number(match[3]),
  };
}

async function requestRange(url, start, end, signal) {
  let response;
  try {
    response = await fetch(url, {
      headers: { Range: `bytes=${start}-${end}` },
      credentials: 'omit',
      signal,
    });
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') {
      throw new BroLoaderError(ERROR_CODES.CANCELLED, 'загрузка отменена');
    }
    throw new BroLoaderError(ERROR_CODES.NETWORK, `медиа: ${error?.message ?? error}`);
  }

  if (response.status === 403 || response.status === 410) {
    throw new BroLoaderError(ERROR_CODES.FORBIDDEN, `медиа: HTTP ${response.status}`, {
      status: response.status,
    });
  }
  if (response.status === 416) return { response, done: true };
  if (response.status !== 200 && response.status !== 206) {
    throw new BroLoaderError(ERROR_CODES.NETWORK, `медиа: HTTP ${response.status}`, {
      status: response.status,
    });
  }
  return { response, done: false };
}

/**
 * Асинхронно отдаёт чанки потока. total = 0, пока сервер не сообщил размер.
 * @param {{
 *   url: string,
 *   expectedBytes?: number,
 *   signal?: AbortSignal,
 *   chunkSize?: number,
 *   onProgress?: (value: { received: number, total: number }) => void,
 * }} options
 * @returns {AsyncGenerator<ArrayBuffer, { received: number, total: number }, void>}
 */
export async function* fetchStream({
  url,
  expectedBytes = 0,
  signal,
  chunkSize = DEFAULT_CHUNK_BYTES,
  onProgress,
}) {
  if (typeof url !== 'string' || !url) {
    throw new BroLoaderError(ERROR_CODES.NETWORK, 'нет ссылки на поток');
  }
  if (signal?.aborted) throw new BroLoaderError(ERROR_CODES.CANCELLED, 'загрузка отменена');

  let total = Number(expectedBytes) > 0 ? Math.round(Number(expectedBytes)) : 0;
  let start = 0;
  let received = 0;

  for (let index = 0; index < MAX_CHUNKS; index += 1) {
    if (signal?.aborted) throw new BroLoaderError(ERROR_CODES.CANCELLED, 'загрузка отменена');
    const requestEnd = total > 0 ? Math.min(start + chunkSize, total) - 1 : start + chunkSize - 1;
    const { response, done } = await requestRange(url, start, requestEnd, signal);
    if (done) break;

    const range = parseContentRange(response.headers.get('content-range'));
    if (range?.total) total = range.total;

    const buffer = await response.arrayBuffer();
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

  if (signal?.aborted) throw new BroLoaderError(ERROR_CODES.CANCELLED, 'загрузка отменена');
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
