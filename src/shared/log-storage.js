// Чтение и очистка кольцевого журнала из storage.local.
// Запись делает только фон (background/log-store.js), поэтому чтение можно
// выполнять и из popup напрямую — отчёт останется доступен, даже если фон не отвечает.
import { STORAGE_KEYS } from './constants.js';
import { api, promisify } from './platform.js';

export const LOG_CHUNK_SIZE = 50;
export const LOG_CHUNK_BYTES = 32 * 1024;
export const LOG_MAX_ENTRIES = 800;
export const LOG_MAX_BYTES = 256 * 1024;
export const LOG_MAX_ERRORS = 100;
export const LOG_VERSION = 1;

const localGet = promisify((...args) => api.storage.local.get(...args));
const localRemove = promisify((...args) => api.storage.local.remove(...args));

function isChunkKey(key) {
  return key.startsWith(STORAGE_KEYS.LOG_CHUNK_PREFIX);
}

function chunkKey(id) {
  return `${STORAGE_KEYS.LOG_CHUNK_PREFIX}${id}`;
}

function asEntries(value) {
  const entries = value && typeof value === 'object' && Array.isArray(value.entries)
    ? value.entries
    : [];
  return entries.filter((entry) => entry && Number.isFinite(entry.t));
}

function sortEntries(entries) {
  return entries.sort((a, b) => (a.t - b.t) || ((a.seq ?? 0) - (b.seq ?? 0)));
}

/**
 * @typedef {{
 *   version: number,
 *   nextChunk: number,
 *   chunks: Array<{ id: number, count: number, bytes: number, firstT: number, lastT: number }>,
 *   total: number,
 *   bytes: number,
 *   updatedAt: number,
 * }} LogHead
 */

/**
 * @returns {Promise<{ head: LogHead|null, entries: Array<Record<string, unknown>>, errors: Array<Record<string, unknown>> }>}
 */
export async function readLogSnapshot() {
  let head = null;
  let errors = [];

  try {
    const storedHead = await localGet({ [STORAGE_KEYS.LOG_HEAD]: null });
    head = storedHead?.[STORAGE_KEYS.LOG_HEAD] ?? null;
    const storedErrors = await localGet({ [STORAGE_KEYS.LOG_ERRORS]: [] });
    errors = Array.isArray(storedErrors?.[STORAGE_KEYS.LOG_ERRORS])
      ? storedErrors[STORAGE_KEYS.LOG_ERRORS]
      : [];
  } catch {
    return { head: null, entries: [], errors: [] };
  }

  let entries = [];
  if (Array.isArray(head?.chunks) && head.chunks.length > 0) {
    const keys = head.chunks
      .map((chunk) => chunk?.id)
      .filter((id) => Number.isInteger(id))
      .map(chunkKey);
    try {
      const stored = keys.length > 0 ? await localGet(keys) : {};
      for (const key of keys) entries.push(...asEntries(stored?.[key]));
    } catch {
      entries = [];
    }
  }

  // Страховка от потерянного head: собираем оставшиеся чанки по префиксу.
  if (entries.length === 0) {
    try {
      const all = await localGet(null);
      const orphanKeys = Object.keys(all ?? {}).filter(isChunkKey);
      for (const key of orphanKeys) entries.push(...asEntries(all[key]));
    } catch {
      // пустой журнал — нормальное состояние
    }
  }

  sortEntries(entries);
  return { head, entries, errors };
}

/**
 * Отсекает буфер ошибок по окну кольца (разбор лога 10.12, §4): log:errors раньше
 * подчинялся только лимиту записей (100), поэтому ошибки многодневной
 * давности лежали рядом со свежими событиями отчёта.
 * Ошибки старше самой старой записи кольца считаются протухшими.
 * Если окно неизвестно (кольцо пусто или firstT не заполнен) — ничего
 * не отсекаем; если ничего не отсеялось — возвращаем тот же массив.
 * @param {Array<Record<string, unknown>>} errors
 * @param {Array<{ firstT?: number }>} [chunks] — head.chunks
 * @returns {Array<Record<string, unknown>>}
 */
export function pruneStaleErrors(errors, chunks) {
  if (!Array.isArray(errors) || errors.length === 0) return Array.isArray(errors) ? errors : [];
  const oldestT = (chunks ?? [])
    .map((chunk) => Number(chunk?.firstT) || 0)
    .filter((t) => t > 0)
    .sort((a, b) => a - b)[0] ?? 0;
  if (oldestT <= 0) return errors;
  const kept = errors.filter((entry) => !Number.isFinite(entry?.t) || entry.t >= oldestT);
  return kept.length === errors.length ? errors : kept;
}

/**
 * Удаляет все ключи журнала, включая осиротевшие чанки.
 */
export async function clearLogSnapshot() {
  try {
    const all = await localGet(null);
    const keys = Object.keys(all ?? {}).filter(
      (key) => key === STORAGE_KEYS.LOG_HEAD
        || key === STORAGE_KEYS.LOG_ERRORS
        || isChunkKey(key),
    );
    if (keys.length > 0) await localRemove(keys);
  } catch {
    // storage.local может быть недоступен при выгрузке расширения
  }
}

export { chunkKey, isChunkKey };
