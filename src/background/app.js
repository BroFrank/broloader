// Общая проводка фона (T4.3): единый канал сообщений, core-сообщения,
// задания, host-разрешения и будильник keep-alive. Точки входа —
// index.js (release: без журнала) и index-dev.js (dev: плюс log-store,
// log-сообщения и логирование жизненного цикла). Логирование
// onSuspend/onInstalled/onStartup живёт только в dev-ветке: в release-
// сборке журнала нет (AGENTS.md §10.1), и log-ключи в storage.local
// пишет только dev.
import { MESSAGE } from '../shared/constants.js';
import { BroLoaderError, ERROR_CODES } from '../shared/errors.js';
import { logInfo } from '../shared/log.js';
import { onMessage } from '../shared/messaging.js';
import { api } from '../shared/platform.js';
import { getHostPermissionState, requestHostPatterns } from '../shared/permissions.js';
import {
  cancelJob,
  getJobs,
  handleOffscreenDone,
  handleOffscreenFailed,
  handleOffscreenProgress,
  keepAliveTick,
  resolveFormats,
  startJob,
} from './jobs.js';
import { onKeepAliveTick } from './keep-alive.js';
import { relayToTab } from './media-source.js';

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

    case MESSAGE.OFFSCREEN_PROGRESS:
      return handleOffscreenProgress(message.payload ?? {});

    case MESSAGE.OFFSCREEN_DONE:
      return handleOffscreenDone(message.payload ?? {});

    case MESSAGE.OFFSCREEN_FAILED:
      return handleOffscreenFailed(message.payload ?? {});

    case MESSAGE.MEDIA_RELAY:
      // Offscreen-документ Chrome не имеет tabs API: его медиа-запросы к
      // вкладке пересылает фон (ADR-19, media-source.js). Ответ — данные
      // вкладки как есть; ошибки идут конвертом messaging.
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
});

// Будильник keep-alive (Firefox): срабатывание сбрасывает таймер простоя
// event page и будит её после выгрузки. Обработчик перепроверяет очередь задач —
// см. jobs.keepAliveTick (на пробуждении зомби-задачи не «ведутся», будильник
// снимается, чтобы страница не просыпалась вечно).
onKeepAliveTick(() => {
  void keepAliveTick().catch(() => {});
});