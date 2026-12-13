// Сохранение файла стандартным downloads API: прогресс, отмена, uniquify (AGENTS.md §9).
import { BroLoaderError, ERROR_CODES } from '../shared/errors.js';
import { logErrorFrom, logInfo, logWarn } from '../shared/log.js';
import { api, promisify } from '../shared/platform.js';

const POLL_INTERVAL_MS = 700;

const downloadsDownload = promisify((...args) => api.downloads.download(...args));
const downloadsSearch = promisify((...args) => api.downloads.search(...args));
const downloadsCancel = promisify((...args) => api.downloads.cancel(...args));
const downloadsErase = promisify((...args) => api.downloads.erase(...args));

function abortError() {
  return new BroLoaderError(ERROR_CODES.CANCELLED, 'загрузка отменена');
}

// Отмена после полной записи файла на диск: cancelDownload для завершившейся
// загрузки — no-op, и файл остался бы сиротой при состоянии «cancelled».
// Поймано прогоном матрицы §6 (13.12): abort прилетает в последний sleep(700),
// а файл в это окно дописывается — кейс cancel_mid_mux находил полный файл.
async function eraseIfComplete(downloadId) {
  if (!Number.isFinite(downloadId)) return;
  try {
    const items = await downloadsSearch({ id: downloadId });
    const item = Array.isArray(items) ? items[0] : null;
    if (item?.state === 'complete') await downloadsErase([downloadId]);
  } catch {
    // Уборка best-effort: задача уже отменена, ошибку здесь некуда нести.
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Запускает download и ждёт завершения. Прогресс отдаётся из downloads.search.
 * @param {{
 *   url: string,
 *   filename: string,
 *   signal?: AbortSignal,
 *   onStarted?: (downloadId: number) => void,
 *   onProgress?: (value: { received: number, total: number }) => void,
 * }} options
 */
export async function saveFile({ url, filename, signal, onStarted, onProgress }) {
  let downloadId;
  try {
    downloadId = await downloadsDownload({
      url,
      filename,
      conflictAction: 'uniquify',
      saveAs: false,
    });
  } catch (error) {
    logErrorFrom('save', 'start_failed', error);
    throw new BroLoaderError(ERROR_CODES.DOWNLOAD_FAILED, `downloads.download: ${error?.message ?? error}`);
  }
  if (!Number.isFinite(downloadId)) {
    logErrorFrom('save', 'no_id', new Error('downloads.download не вернул id'));
    throw new BroLoaderError(ERROR_CODES.DOWNLOAD_FAILED, 'downloads.download не вернул id');
  }
  logInfo('save', 'start', {
    downloadId,
    filenameLength: String(filename ?? '').length,
  });
  onStarted?.(downloadId);

  try {
    for (;;) {
      if (signal?.aborted) {
        await cancelDownload(downloadId).catch(() => {});
        throw abortError();
      }

      let item = null;
      try {
        const items = await downloadsSearch({ id: downloadId });
        item = Array.isArray(items) ? items[0] : null;
      } catch (error) {
        logErrorFrom('save', 'search_failed', error, { downloadId });
        throw new BroLoaderError(ERROR_CODES.DOWNLOAD_FAILED, `downloads.search: ${error?.message ?? error}`);
      }

      if (item) {
        const total = Number(item.totalBytes) || Number(item.fileSize) || 0;
        const received = Number(item.bytesReceived) || 0;
        onProgress?.({ received, total });

        if (item.state === 'complete') {
          logInfo('save', 'complete', { downloadId, received, total });
          return item;
        }
        if (item.state === 'interrupted') {
          logWarn('save', 'interrupted', {
            downloadId,
            error: item.error ?? null,
            received,
            total,
            pct: total > 0 ? Math.round((received / total) * 100) : null,
          });
          if (signal?.aborted || item.error === 'USER_CANCELED') throw abortError();
          throw new BroLoaderError(
            ERROR_CODES.DOWNLOAD_FAILED,
            `downloads: ${item.error ?? 'interrupted'}`,
          );
        }
      }

      await sleep(POLL_INTERVAL_MS, signal);
    }
  } catch (error) {
    // Отмена в окне между записью файла и его состоянием complete: убираем
    // файл, иначе отмена оставляет его на диске (см. eraseIfComplete).
    if (error?.code === ERROR_CODES.CANCELLED) await eraseIfComplete(downloadId);
    throw error;
  }
}

export async function cancelDownload(downloadId) {
  if (!Number.isFinite(downloadId)) return;
  try {
    await downloadsCancel(downloadId);
  } catch {
    // Загрузка могла уже завершиться.
  }
}
