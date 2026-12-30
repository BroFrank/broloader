// Общая проводка фона (T4.3): единый канал сообщений, core-сообщения,
// задания, host-разрешения и будильник keep-alive. Точки входа —
// index.js (release: без журнала) и index-dev.js (dev: плюс log-store,
// log-сообщения и логирование жизненного цикла). Логирование
// onSuspend/onInstalled/onStartup живёт только в dev-ветке: в release-
// сборке журнала нет (AGENTS.md §10.1), и log-ключи в storage.local
// пишет только dev.
import { MESSAGE, STAGED_MESSAGE_TYPES } from '../shared/constants.js';
import { BroLoaderError, ERROR_CODES } from '../shared/errors.js';
import { logInfo } from '../shared/log.js';
import { onMessage, sendToBackground } from '../shared/messaging.js';
import { api, isFirefox } from '../shared/platform.js';
import { getHostPermissionState, requestHostPatterns } from '../shared/permissions.js';
import {
  cancelJob,
  ensureOffscreen,
  getJobs,
  handlePipelineDone,
  handlePipelineFailed,
  handlePipelineProgress,
  keepAliveTick,
  resolveFormats,
  startJob,
} from './jobs.js';
import { onKeepAliveTick } from './keep-alive.js';
import { relayToTab } from './media-source.js';
import { handleStageMessage } from './stage-host.js';

// Обработчик сообщений, которым не нашлось места в core-списке: в dev
// через него регистрируются сообщения журнала (LOG_APPEND/FLUSH/
// GET_REPORT/CLEAR). Вызывается до первого сообщения — тело точки
// входа выполняется после вычисления app.js.
let extraHandler = null;

export function setExtraMessageHandler(handler) {
  extraHandler = handler;
}

onMessage(async (message, sender) => {
  const senderTabId = Number.isInteger(sender?.tab?.id) ? sender.tab.id : null;
  const requestedTabId = Number.isInteger(message.payload?.tabId) ? message.payload.tabId : null;
  const tabId = requestedTabId ?? senderTabId;
  switch (message.type) {
    case MESSAGE.PING:
      return {
        ready: true,
        version: api.runtime.getManifest().version,
        at: Date.now(),
      };

    case MESSAGE.GET_FORMATS:
      // siteId необязателен: senders ещё его не шлют, по умолчанию youtube.
      return resolveFormats(message.payload?.videoId, tabId, message.payload?.siteId);

    case MESSAGE.GET_JOBS:
      return getJobs(message.payload?.videoId, message.payload?.siteId);

    case MESSAGE.START_JOB:
      return startJob({ ...(message.payload ?? {}), tabId });

    case MESSAGE.CANCEL_JOB:
      return cancelJob(message.payload?.jobId);

    case MESSAGE.PIPELINE_PROGRESS:
      return handlePipelineProgress(message.payload ?? {});

    case MESSAGE.PIPELINE_DONE:
      return handlePipelineDone(message.payload ?? {});

    case MESSAGE.PIPELINE_FAILED:
      return handlePipelineFailed(message.payload ?? {});

    case MESSAGE.STAGED_OPEN:
    case MESSAGE.STAGED_WRITE:
    case MESSAGE.STAGED_FINISH:
    case MESSAGE.STAGED_COPY:
    case MESSAGE.STAGED_CANCEL:
    case MESSAGE.STAGED_RELEASE: {
      // Staged-мост (ADR-19): в Firefox OPFS и blob:-URL ведёт фоновая
      // страница. В Chrome STAGED_* от content script напрямую забирает
      // offscreen (skip ниже); сюда доходят сообщения extension-страниц.
      if (isFirefox || !api?.offscreen) return handleStageMessage(message);
      await ensureOffscreen();
      // Копирование payload → final идёт в хосте и может занять минуты на
      // сотнях МиБ; остальные операции короткие, но с запасом на медленный диск.
      const timeoutMs = message.type === MESSAGE.STAGED_COPY ? 30 * 60 * 1000 : 120_000;
      return sendToBackground(message.type, message.payload ?? {}, { timeoutMs });
    }

    case MESSAGE.MEDIA_RELAY:
      // Ретрансляция медиа-запроса к вкладке через фон (media-source.js):
      // остаётся совместимым путём для offscreen-контекста Chrome. Основной
      // пайплайн T14.3 тянет медиа напрямую из content script.
      return relayToTab(message.payload);

    case MESSAGE.GET_PERMISSIONS:
      return getHostPermissionState();

    case MESSAGE.REQUEST_PERMISSIONS: {
      const granted = await requestHostPatterns();
      const state = await getHostPermissionState();
      logInfo('bg', 'permissions', {
        granted,
        allGranted: state.allGranted,
        missing: state.missing,
        where: 'request',
      });
      return { granted, ...state };
    }

    default: {
      // Dev-проводка (журнал) может добавить свои сообщения; undefined —
      // сообщение не её, отвечаем неизвестным типом.
      if (extraHandler) {
        const handled = await extraHandler(message, sender);
        if (handled !== undefined) return handled;
      }
      throw new BroLoaderError(ERROR_CODES.UNKNOWN, `неизвестный тип сообщения: ${message.type}`);
    }
  }
}, {
  // Chrome: STAGED_* от content script напрямую обрабатывает offscreen
  // (мост сохранения), поэтому service worker может спать посреди записи,
  // не обрывая message-канал. Фон лишь гарантирует, что offscreen создан
  // до отправки PIPELINE_RUN (startPipelineTask).
  skip: (message, sender) => !isFirefox
    && Boolean(api?.offscreen)
    && Boolean(sender?.tab)
    && STAGED_MESSAGE_TYPES.has(message.type),
});

// Будильник keep-alive (Firefox): срабатывание сбрасывает таймер простоя
// event page и будит её после выгрузки. Обработчик перепроверяет очередь задач —
// см. jobs.keepAliveTick (на пробуждении зомби-задачи не «ведутся», будильник
// снимается, чтобы страница не просыпалась вечно).
onKeepAliveTick(() => {
  void keepAliveTick().catch(() => {});
});