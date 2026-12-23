// Медиа-пайплайн страницы (ADR-19, T14.3): склейка MP4, одиночный fetch и
// кодирование MP3 исполняются в content script (page origin), а не в
// offscreen/фоне. Медиа тянется локальным fetch (shared/fetch-file.js), OPFS
// и blob:-URL ведёт контекст расширения через staged-мост STAGED_*: content
// шлёт готовые пачки/чанки сообщениями единого канала, хост (offscreen в
// Chrome, background page в Firefox) пишет их в файл и возвращает итог.
//
// PIPELINE_RUN отвечает сразу { started: true, jobId }, чтобы фон не держал
// долгий message-канал; прогресс и итог приходят отдельными сообщениями
// PIPELINE_PROGRESS/PIPELINE_DONE/PIPELINE_FAILED. Отмена — PIPELINE_CANCEL:
// контроллер рвёт fetch и кодирование, раннеры удаляют временные файлы.
import { bufferToBase64 } from '../../../shared/base64.js';
import { MESSAGE } from '../../../shared/constants.js';
import { BroLoaderError, ERROR_CODES, toErrorPayload } from '../../../shared/errors.js';
import { logInfo, logWarn } from '../../../shared/log.js';
import { sendToBackground } from '../../../shared/messaging.js';
import { isFirefox } from '../../../shared/platform.js';
import { runFetch, runMux } from '../../../background/mux.js';
import { runMp3 } from '../../../background/mp3.js';

const STAGED_CALL_TIMEOUT_MS = 120_000;
// Копирование payload → финальный идёт целиком в хосте (сотни МиБ/ГиБ):
// таймаут — только страховка от зависшего канала, не ограничение скорости.
const STAGED_COPY_TIMEOUT_MS = 30 * 60 * 1000;
const NOTIFY_TIMEOUT_MS = 8_000;

// jobId → AbortController активной задачи. Один слот — одна задача, но карта
// допускает несколько ключей: отмена адресная по jobId.
const tasks = new Map();
// Открытые дескрипторы staged-моста: на pagehide страница умирает раньше,
// чем раннеры успевают отменить запись, поэтому чистим их сами.
const openStages = new Set();

function abortError() {
  return new BroLoaderError(ERROR_CODES.CANCELLED, 'загрузка отменена');
}

function raceAbort(makePromise, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => reject(abortError());
    signal?.addEventListener('abort', onAbort, { once: true });
    makePromise().then(
      (value) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal?.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function notify(type, payload) {
  return sendToBackground(type, payload, { timeoutMs: NOTIFY_TIMEOUT_MS }).catch((error) => {
    // Фон мог быть перезапущен/закрыт: итог задачи уже некому принять, но
    // отмену и очистку это не отменяет.
    logWarn('pipeline', 'notify_failed', {
      type,
      jobId: payload?.jobId ?? null,
      message: String(error?.message ?? error),
    });
  });
}

// Чанк для STAGED_WRITE. Chrome сериализует сообщения в JSON — только
// base64-строка; Firefox понимает структурное клонирование и получает
// байты копией по индексам (без Xray-видов чужого realm): base64 в
// Firefox давал ~5× файла пика RSS на IPC-буферах до сборки мусора (T14.4).
function wireChunk(chunk) {
  if (!isFirefox) return bufferToBase64(chunk);
  const view = ArrayBuffer.isView(chunk) ? chunk : new Uint8Array(chunk);
  const copy = new Uint8Array(view.byteLength);
  for (let i = 0; i < view.byteLength; i += 1) copy[i] = view[i];
  return copy;
}

/**
 * Удалённый staged-адаптер для раннеров: тот же контракт, что у
 * createLocalStaged (open → handle с write/finish/cancel/copyTo/release),
 * но каждая операция — сообщение STAGED_* хосту в контексте расширения.
 * @param {AbortSignal} [signal]
 */
export function createRemoteStaged(signal) {
  async function call(type, payload, { timeoutMs = STAGED_CALL_TIMEOUT_MS, abortSignal = null } = {}) {
    const promise = () => sendToBackground(type, payload, { timeoutMs });
    return abortSignal ? raceAbort(promise, abortSignal) : promise();
  }

  return {
    async open(name) {
      const opened = await call(MESSAGE.STAGED_OPEN, { name });
      const stageId = opened?.stageId;
      if (!stageId) {
        throw new BroLoaderError(ERROR_CODES.STORAGE_FAILED, 'staged-мост не вернул дескриптор');
      }
      openStages.add(stageId);
      const handle = {
        stageId,
        key: opened.key,
        async write(chunk) {
          if (signal?.aborted) throw abortError();
          // Chrome: base64 переживает JSON-границу сообщений; Firefox:
          // бинарный чанк (см. wireChunk).
          await call(
            MESSAGE.STAGED_WRITE,
            { stageId, data: wireChunk(chunk) },
            { abortSignal: signal },
          );
        },
        async finish(options = {}) {
          if (signal?.aborted) throw abortError();
          return call(
            MESSAGE.STAGED_FINISH,
            { stageId, mimeType: options.mimeType },
            { abortSignal: signal },
          );
        },
        async cancel() {
          try {
            const result = await sendToBackground(
              MESSAGE.STAGED_CANCEL,
              { stageId },
              { timeoutMs: STAGED_CALL_TIMEOUT_MS },
            );
            return Boolean(result?.removed ?? result?.cancelled);
          } catch (error) {
            logWarn('pipeline', 'staged_cancel_failed', {
              stageId,
              message: String(error?.message ?? error),
            });
            return false;
          } finally {
            openStages.delete(stageId);
          }
        },
        async copyTo(target, { signal: copySignal } = {}) {
          const sig = copySignal ?? signal;
          if (sig?.aborted) throw abortError();
          if (!target?.stageId) {
            throw new BroLoaderError(ERROR_CODES.STORAGE_FAILED, 'staged-мост: нет цели копии');
          }
          const result = await call(
            MESSAGE.STAGED_COPY,
            { sourceId: stageId, targetId: target.stageId },
            { timeoutMs: STAGED_COPY_TIMEOUT_MS, abortSignal: sig },
          );
          // Успешная копия удаляет исходник в хосте — дескриптор больше не нужен.
          openStages.delete(stageId);
          return result;
        },
        release() {
          // Файл и blob:-URL остаются жить до сохранения/уборки фоном;
          // освобождаем только дескриптор в карте хоста (fire-and-forget).
          openStages.delete(stageId);
          void call(MESSAGE.STAGED_RELEASE, { stageId }, { timeoutMs: 2_000 }).catch(() => {});
        },
      };
      return handle;
    },
  };
}

const RUNNERS = Object.freeze({
  fetch: runFetch,
  mux: runMux,
  mp3: runMp3,
});

/**
 * Запускает пайплайн задачи в контексте страницы. Отвечает сразу; итог
 * приходит фону сообщением PIPELINE_DONE/FAILED.
 * @param {{ jobId?: string, kind?: 'fetch'|'mux'|'mp3', payload?: Record<string, any> }} request
 */
export async function startPipeline(request) {
  const jobId = request?.jobId;
  const kind = request?.kind;
  const runner = RUNNERS[kind];
  if (!jobId) {
    throw new BroLoaderError(ERROR_CODES.UNKNOWN, 'пайплайн без jobId');
  }
  if (!runner) {
    throw new BroLoaderError(ERROR_CODES.UNKNOWN, `неизвестный пайплайн: ${kind}`);
  }
  if (tasks.has(jobId)) {
    throw new BroLoaderError(ERROR_CODES.BUSY, 'пайплайн этой задачи уже выполняется');
  }

  const controller = new AbortController();
  tasks.set(jobId, controller);
  const payload = { ...(request?.payload ?? {}), jobId };
  logInfo('pipeline', 'start', { jobId, kind });

  const runnerTask = (async () => {
    let outcome;
    try {
      const result = await runner(payload, {
        signal: controller.signal,
        staged: createRemoteStaged(controller.signal),
        onProgress: (progress) => {
          if (controller.signal.aborted || !Number.isFinite(progress)) return;
          // Прогресс не критичен для терминала: не ждём ответа и не копим
          // отклонённые промисы при перезапуске фона.
          void sendToBackground(
            MESSAGE.PIPELINE_PROGRESS,
            { jobId, progress },
            { timeoutMs: NOTIFY_TIMEOUT_MS },
          ).catch(() => {});
        },
      });
      outcome = {
        type: MESSAGE.PIPELINE_DONE,
        payload: {
          jobId,
          blobUrl: result.blobUrl,
          sizeBytes: result.sizeBytes,
          key: result.key ?? null,
        },
      };
    } catch (error) {
      outcome = {
        type: MESSAGE.PIPELINE_FAILED,
        payload: { jobId, error: toErrorPayload(error) },
      };
    } finally {
      // Освобождаем jobId до отправки итога: фон, получив ошибку, может
      // сразу повторить задачу (FORBIDDEN → повторный резолв), и новый
      // PIPELINE_RUN не должен упереться в старую запись карты.
      tasks.delete(jobId);
    }
    await notify(outcome.type, outcome.payload);
  })();
  // Ошибки раннера превращаются в PIPELINE_FAILED, но страховка от
  // unhandled rejection на случай сбоя самой отправки.
  void runnerTask;

  return { started: true, jobId };
}

/**
 * Отменяет пайплайн задачи: рвёт fetch/кодирование. Раннер сам отправит
 * PIPELINE_FAILED(CANCELLED) и удалит временные файлы.
 * @param {{ jobId?: string }} request
 */
export function cancelPipeline(request) {
  const jobId = request?.jobId;
  const controller = tasks.get(jobId);
  if (!controller) return { cancelled: false };
  controller.abort();
  logInfo('pipeline', 'cancel', { jobId });
  return { cancelled: true };
}

/**
 * Аварийная уборка при уходе страницы/SPA-переходе (T14.4/T14.5): раннеры
 * не успеют доиграть. Сообщаем фону терминал по каждой активной задаче и
 * отменяем открытые дескрипторы staged-моста (файлы и blob:-URL уберёт фон
 * по ключам задачи и ответу STAGED_CANCEL).
 */
export function abortAllPipelines() {
  const active = [...tasks.entries()];
  for (const [jobId, controller] of active) {
    if (controller.signal.aborted) continue;
    controller.abort();
    void notify(MESSAGE.PIPELINE_FAILED, { jobId, error: toErrorPayload(abortError()) });
  }
  const stages = [...openStages];
  openStages.clear();
  for (const stageId of stages) {
    void sendToBackground(MESSAGE.STAGED_CANCEL, { stageId }, { timeoutMs: 2_000 }).catch(() => {});
  }
  return { jobs: active.length, stages: stages.length };
}

let pagehideInstalled = false;

/**
 * Вешает уборку на pagehide и SPA-переход один раз за жизнь страницы
 * (T14.4/T14.5). При SPA-переходе страница не умирает, но контролы старого
 * видео снимаются, а пайплайн продолжал бы качать без UI и держать слот —
 * поэтому активные задачи отменяются так же, как при pagehide.
 */
export function installPipelinePagehide() {
  if (pagehideInstalled || typeof globalThis.addEventListener !== 'function') return;
  pagehideInstalled = true;
  globalThis.addEventListener('pagehide', () => {
    abortAllPipelines();
  });
  globalThis.addEventListener('yt-navigate-start', () => {
    abortAllPipelines();
  });
}

/** Сколько пайплайнов выполняется (для тестов и диагностики). */
export function pipelineTaskCount() {
  return tasks.size;
}
