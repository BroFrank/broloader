// Дисковый staging результата задачи (ADR-18, T9.3).
// Чанки пишутся последовательно в файл OPFS — весь файл не поднимается в
// память ни на одной стадии. Работает там же, где создаётся файл: offscreen
// (Chrome) или background page (Firefox) — только там есть
// URL.createObjectURL (в realm воркера его нет, см. T9.2).
// Файлы живут в подкаталоге 'staging' OPFS-корня (per-origin): чистка
// сирот не задевает остальные ключи хранилища.
import { BroLoaderError, ERROR_CODES } from '../shared/errors.js';
import { logInfo, logWarn } from '../shared/log.js';

const STAGING_DIR = 'staging';
const FILE_SUFFIX = '.bin';
// Как часто сбрасывать запись на диск (байт): тот же шаг, что в замере
// T14.1 (tools/page-fetch-spike.mjs) — 32 МиБ.
const FLUSH_BYTES = 32 * 1024 * 1024;
// Имя файла уходит в журнал и в ключ удаления; jobId вида job-1700…-3,
// но режем на всякий случай — имя не должно нести путь.
const NAME_MAX = 96;

function sanitizeName(jobId) {
  const raw = String(jobId ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  return (raw || 'job').slice(0, NAME_MAX);
}

// Ошибки OPFS приходят как DOMException с именем (QuotaExceededError и др.),
// а не как наш BroLoaderError — переводим в код задачи, чтобы UI показал
// понятный текст, а не «undefined».
function stagingError(phase, error, context = {}) {
  const name = error?.name ?? 'Error';
  const quota = name === 'QuotaExceededError' || name === 'NotEnoughSpaceError';
  return new BroLoaderError(
    ERROR_CODES.STORAGE_FAILED,
    quota ? 'staging: нет места на диске' : `staging: ${phase}: ${error?.message ?? error}`,
    { phase, errorName: name, ...context },
  );
}

/**
 * OPFS-корень периметра. Единая точка «где взять root», чтобы тесты
 * подменяли её поддельным handle, а рантайм — настоящим.
 * @returns {Promise<FileSystemDirectoryHandle>}
 */
export async function opfsRoot() {
  if (typeof globalThis.navigator?.storage?.getDirectory !== 'function') {
    throw new BroLoaderError(ERROR_CODES.STORAGE_FAILED, 'staging: OPFS недоступен');
  }
  return globalThis.navigator.storage.getDirectory();
}

async function stagingDirectory(getRoot) {
  let root;
  try {
    root = await (getRoot ?? opfsRoot)();
  } catch (error) {
    if (error instanceof BroLoaderError) throw error;
    throw stagingError('root', error);
  }
  try {
    return await root.getDirectoryHandle(STAGING_DIR, { create: true });
  } catch (error) {
    throw stagingError('directory', error);
  }
}

/**
 * Открывает временный файл задачи: уникальное имя по job id, последующая
 * запись чанков, finish() → blob:-URL (ленивый File-handle, весь файл в
 * память не поднимается) + размер + ключ для удаления.
 * @param {string} jobId
 * @param {{ getRoot?: () => Promise<FileSystemDirectoryHandle> }} [options]
 * @returns {Promise<{
 *   key: string,
 *   write: (chunk: Uint8Array | ArrayBuffer) => Promise<void>,
 *   finish: (options?: { mimeType?: string }) => Promise<{ blobUrl: string, sizeBytes: number, key: string }>,
 *   cancel: () => Promise<boolean>,
 * }>}
 */
export async function openStagedFile(jobId, { getRoot } = {}) {
  const dir = await stagingDirectory(getRoot);
  const key = `${sanitizeName(jobId)}${FILE_SUFFIX}`;

  let handle;
  try {
    handle = await dir.getFileHandle(key, { create: true });
  } catch (error) {
    throw stagingError('open', error, { key });
  }

  let writable;
  try {
    writable = await handle.createWritable();
  } catch (error) {
    throw stagingError('createWritable', error, { key });
  }

  let size = 0;
  let closed = false;
  let result = null;
  let unflushed = 0;

  return {
    key,

    /** Чанк дописывается в конец файла; в памяти остаётся только сам чанк. */
    async write(chunk) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      try {
        await writable.write(bytes);
      } catch (error) {
        throw stagingError('write', error, { key, offset: size });
      }
      size += bytes.byteLength;
      unflushed += bytes.byteLength;
      // Firefox копит запись FileSystemWritableFileStream в памяти до
      // flush/close (замер T14.4: 2,5 ГиБ дали ~10 ГиБ RSS) — сбрасываем на
      // диск пачками, чтобы пик памяти не рос с размером файла. В Chromium
      // flush есть не везде, там запись и так уходит на диск.
      if (unflushed >= FLUSH_BYTES) {
        try {
          await writable.flush?.();
        } catch (error) {
          throw stagingError('flush', error, { key, offset: size });
        }
        unflushed = 0;
      }
    },

    /**
     * Закрывает файл и отдаёт blob:-URL, размер и ключ очистки.
     * @param {{ mimeType?: string }} [options] MIME итогового файла: OPFS его
     *   не хранит, а Chromium выводит расширение запасного имени скачивания из
     *   типа blob (когда filename теряется внутри downloads, troubleshooting
     *   §2) — без типа имя оставалось голым UUID.
     * @returns {Promise<{ blobUrl: string, sizeBytes: number, key: string }>}
     */
    async finish({ mimeType } = {}) {
      if (result) return result;
      if (!closed) {
        try {
          await writable.close();
        } catch (error) {
          throw stagingError('close', error, { key, sizeBytes: size });
        }
        closed = true;
      }
      let file;
      try {
        file = await handle.getFile();
      } catch (error) {
        throw stagingError('getFile', error, { key });
      }
      // Обёртка без копии байтов: File-партс — ссылка на исходный blob,
      // данные остаются в OPFS и читаются лениво. OPFS не хранит MIME:
      // getFile отдаёт пустой тип или application/octet-stream (проверено
      // в Brave, 16.12) — оба заменяем.
      const untitled = !file.type || file.type === 'application/octet-stream';
      if (mimeType && file instanceof Blob && untitled) {
        file = new File([file], key, { type: mimeType });
      }
      if (typeof URL?.createObjectURL !== 'function') {
        // В realm воркера URL — только WHATWG-конструктор (T9.2): файл должен
        // создаваться в контексте-писателе, иначе blob:-URL не получить.
        throw new BroLoaderError(
          ERROR_CODES.STORAGE_FAILED,
          'staging: URL.createObjectURL недоступен в этом контексте',
          { key },
        );
      }
      // await — на случай асинхронной подмены в тестах; в рантайме это строка.
      const blobUrl = await URL.createObjectURL(file);
      result = { blobUrl, sizeBytes: file.size, key };
      logInfo('staging', 'finish', { key, sizeBytes: file.size });
      return result;
    },

    /** Отменяет запись и удаляет файл; идемпотентна, ошибки — best-effort. */
    async cancel() {
      if (!closed) {
        closed = true;
        try {
          await writable.abort?.();
        } catch {
          // воркер мог умереть вместе с записью
        }
      }
      return removeStagedFile(key, { getRoot }).catch((error) => {
        logWarn('staging', 'cancel_remove_failed', { key, message: String(error?.message ?? error) });
        return false;
      });
    },
  };
}

// Даём событийному циклу страницы передышку при потоковом копировании
// payload'а склейки (сотни МиБ): fetch/диск асинхронны, но цикл без
// явного yield всё равно может подвесить UI на ровном месте.
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Копия payload-файла в финальный: blob:-URL → body reader → write чанками.
 * Потоковый fetch blob:-URL из OPFS проверен в обоих браузерах (T9.2), поэтому
 * весь файл в память не поднимается. Отмена и сбой — ошибкой раннера;
 * после успешной копии исходник удаляется и его blob:-URL отзывается.
 * @param {ReturnType<Awaited<ReturnType<typeof openStagedFile>>> | any} sourceHandle
 * @param {{ write: (chunk: Uint8Array) => Promise<void> }} targetHandle
 * @param {AbortSignal} [signal]
 * @param {{ getRoot?: () => Promise<FileSystemDirectoryHandle> }} [options]
 */
export async function copyStagedFile(sourceHandle, targetHandle, signal, { getRoot } = {}) {
  const source = await sourceHandle.finish();
  try {
    let response;
    try {
      response = await fetch(source.blobUrl, { signal });
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') {
        throw new BroLoaderError(ERROR_CODES.CANCELLED, 'загрузка отменена');
      }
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
    let turns = 0;
    try {
      for (;;) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw new BroLoaderError(ERROR_CODES.CANCELLED, 'загрузка отменена');
        }
        const part = await reader.read();
        if (part.done) break;
        const view = part.value;
        if (!view?.byteLength) continue;
        await targetHandle.write(view);
        copied += view.byteLength;
        turns += 1;
        // Отдаём цикл странице не реже, чем раз в несколько чанков читателя.
        if (turns % 16 === 0) await tick();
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
    return source;
  } catch (error) {
    // Копия не удалась: blob:-URL payload'а больше не нужен (файл убирает
    // catch раннера через cancel), иначе URL держал бы файл до конца жизни документа.
    try {
      URL.revokeObjectURL(source.blobUrl);
    } catch {
      // уже отозван
    }
    throw error;
  }
}

/**
 * Локальный адаптер staging для раннеров (Node-тесты, прямой путь без
 * content script): open(name) → handle с тем же контрактом, что у моста
 * STAGED_* из content script (write/finish/cancel/copyTo/release).
 * @param {{ getRoot?: () => Promise<FileSystemDirectoryHandle> }} [options]
 */
export function createLocalStaged({ getRoot } = {}) {
  return {
    async open(name) {
      const file = await openStagedFile(name, { getRoot });
      let result = null;
      const handle = {
        key: file.key,
        write: (chunk) => file.write(chunk),
        async finish(options) {
          if (!result) result = await file.finish(options);
          return result;
        },
        async cancel() {
          const removed = await file.cancel();
          if (result?.blobUrl) {
            try {
              URL.revokeObjectURL(result.blobUrl);
            } catch {
              // уже отозван
            }
            result = null;
          }
          return removed;
        },
        copyTo(target, { signal } = {}) {
          return copyStagedFile(handle, target, signal, { getRoot });
        },
        // Симметрия с мостом content script: локальному handle'у держать
        // нечего — файл живёт в этом же процессе до finish/cancel.
        release() {},
      };
      return handle;
    },
  };
}

/**
 * Ключи файлов идущей задачи. Ключ становится известен только после
 * finish(), а prune при старте фона (T9.6) обязан сохранить файлы живых
 * задач до их finish — выводим имена из job id: финальный файл и payload
 * склейки (mux.js называет его `${jobId}-payload`).
 * @param {string} jobId
 * @returns {Set<string>}
 */
export function stagedKeysForJob(jobId) {
  const base = sanitizeName(jobId);
  return new Set([`${base}${FILE_SUFFIX}`, `${base}-payload${FILE_SUFFIX}`]);
}

/**
 * Удаляет staged-файл. NotFoundError — уже удалён, не ошибка.
 * @param {string} key имя файла из openStagedFile
 * @param {{ getRoot?: () => Promise<FileSystemDirectoryHandle> }} [options]
 * @returns {Promise<boolean>} удалён ли файл
 */
export async function removeStagedFile(key, { getRoot } = {}) {
  const dir = await stagingDirectory(getRoot);
  try {
    await dir.removeEntry(key);
    return true;
  } catch (error) {
    if (error?.name === 'NotFoundError') return false;
    throw stagingError('remove', error, { key });
  }
}

/**
 * Подчищает «осиротевшие» файлы: вызывается при старте фона (T9.6), когда
 * записывающих задач ещё нет. keep — набор ключей живых задач, если он
 * известен (иначе удаляется всё содержимое staging-каталога).
 * @param {{ keep?: Set<string> | null, getRoot?: () => Promise<FileSystemDirectoryHandle> }} [options]
 * @returns {Promise<{ removed: number, kept: number, failed: string[] }>}
 */
export async function pruneStaleStaging({ keep = null, getRoot } = {}) {
  const dir = await stagingDirectory(getRoot);
  let removed = 0;
  let kept = 0;
  const failed = [];
  for await (const key of dir.keys()) {
    if (keep?.has(key)) {
      kept += 1;
      continue;
    }
    try {
      await dir.removeEntry(key);
      removed += 1;
    } catch (error) {
      failed.push(key);
      logWarn('staging', 'prune_failed', { key, message: String(error?.message ?? error) });
    }
  }
  logInfo('staging', 'prune', { removed, kept, failed: failed.length });
  return { removed, kept, failed };
}