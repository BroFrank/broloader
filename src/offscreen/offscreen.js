// Offscreen-документ Chrome: склейка MP4, одиночный fetch и MP3.
// Отвечает только на свои сообщения, чтобы не конкурировать с фоном
// за ответы на запросы content script.
import { MESSAGE } from '../shared/constants.js';
import { toErrorPayload } from '../shared/errors.js';
import { initLogging, logError, logErrorFrom, logInfo } from '../shared/log.js';
import { api } from '../shared/platform.js';
import { runMp3 } from '../background/mp3.js';
import { runFetch, runMux } from '../background/mux.js';

initLogging({ context: 'offscreen' });

const tasks = new Map();

const OFFSCREEN_TYPES = new Set([
  MESSAGE.OFFSCREEN_MUX,
  MESSAGE.OFFSCREEN_FETCH,
  MESSAGE.OFFSCREEN_MP3,
  MESSAGE.OFFSCREEN_CANCEL,
  MESSAGE.OFFSCREEN_REVOKE,
]);

function sendExtensionMessage(message) {
  try {
    const result = api.runtime.sendMessage(message);
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch {
    // фон мог быть перезапущен; прогресс не критичен
  }
}

function startTask(type, payload) {
  const jobId = payload?.jobId;
  if (!jobId) throw new Error('нет jobId');
  if (tasks.has(jobId)) throw new Error('задача уже выполняется');

  const controller = new AbortController();
  tasks.set(jobId, controller);

  const task = type === MESSAGE.OFFSCREEN_MUX
    ? runMux
    : type === MESSAGE.OFFSCREEN_MP3
      ? runMp3
      : runFetch;

  logInfo('offscreen', 'task', { type, jobId });

  const runner = (async () => {
    try {
      const result = await task(payload, {
        signal: controller.signal,
        onProgress: (progress) => {
          sendExtensionMessage({
            type: MESSAGE.OFFSCREEN_PROGRESS,
            payload: { jobId, progress },
          });
        },
      });
      sendExtensionMessage({
        type: MESSAGE.OFFSCREEN_DONE,
        // key — ключ staged-файла на диске (ADR-18): фон хранит его в задаче
        // и удаляет после сохранения. Все три раннера (runFetch/runMux/runMp3)
        // его отдают.
        payload: {
          jobId,
          blobUrl: result.blobUrl,
          sizeBytes: result.sizeBytes,
          key: result.key ?? null,
        },
      });
    } catch (error) {
      logErrorFrom('offscreen', 'task_failed', error, { type, jobId });
      sendExtensionMessage({
        type: MESSAGE.OFFSCREEN_FAILED,
        payload: { jobId, error: toErrorPayload(error) },
      });
    } finally {
      tasks.delete(jobId);
    }
  })();

  void runner;
  return { started: true, jobId };
}

async function handle(message) {
  switch (message.type) {
    case MESSAGE.OFFSCREEN_MUX:
    case MESSAGE.OFFSCREEN_FETCH:
    case MESSAGE.OFFSCREEN_MP3:
      return startTask(message.type, message.payload ?? {});
    case MESSAGE.OFFSCREEN_CANCEL: {
      const jobId = message.payload?.jobId;
      const controller = tasks.get(jobId);
      if (controller) controller.abort();
      return { cancelled: Boolean(controller) };
    }
    case MESSAGE.OFFSCREEN_REVOKE: {
      const url = message.payload?.url;
      if (typeof url === 'string' && url.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // уже отозван
        }
      }
      return { revoked: true };
    }
    default:
      return { ignored: true };
  }
}

globalThis.addEventListener?.('unhandledrejection', (event) => {
  logError('offscreen', 'unhandled_rejection', event?.reason ?? 'unknown');
});
globalThis.addEventListener?.('error', (event) => {
  logError('offscreen', 'unhandled_error', event?.error ?? event?.message ?? 'unknown');
});

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !OFFSCREEN_TYPES.has(message.type)) return undefined;
  handle(message).then(
    (data) => sendResponse({ ok: true, data }),
    (error) => sendResponse({ ok: false, error: toErrorPayload(error) }),
  );
  return true;
});
