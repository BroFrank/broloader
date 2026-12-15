// Фон расширения. Chrome запускает его как service worker, Firefox — как event page.
import { MESSAGE } from '../shared/constants.js';
import { BroLoaderError, ERROR_CODES } from '../shared/errors.js';
import { initLogging, logError, logInfo, logWarn } from '../shared/log.js';
import { onMessage } from '../shared/messaging.js';
import { api } from '../shared/platform.js';
import { getHostPermissionState, requestHostPatterns } from '../shared/permissions.js';
import {
  activeJobCount,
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
import { appendLogs, clearLogs, flushLogs, getLogReport } from './log-store.js';
import { getSettings, onSettingsChange } from '../shared/settings.js';

initLogging({ context: 'bg', sink: (entries) => appendLogs(entries) });

// Кэш настроек держим свежим: jobFilename читает шаблон из кэша,
// а пишут в storage.sync popup и контролы.
void getSettings();
onSettingsChange(() => {});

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

    case MESSAGE.LOG_APPEND:
      return appendLogs(message.payload?.entries, { tabId: senderTabId });

    case MESSAGE.LOG_FLUSH:
      return flushLogs();

    case MESSAGE.GET_LOG_REPORT:
      return getLogReport({
        page: typeof message.payload?.page === 'string' ? message.payload.page : null,
        videoId: typeof message.payload?.videoId === 'string' ? message.payload.videoId : null,
        viewport: message.payload?.viewport ?? null,
      });

    case MESSAGE.CLEAR_LOGS:
      return clearLogs();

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

    default:
      throw new BroLoaderError(ERROR_CODES.UNKNOWN, `неизвестный тип сообщения: ${message.type}`);
  }
});

// Состояние host-разрешений фиксируем при установке и старте браузера:
// если что-то не выдано, отчёт покажет это сразу, не дожидаясь, пока
// пользователь заметит пустой UI (PLAN.md фаза 8, риск #8).
function logHostPermissions(where) {
  void getHostPermissionState().then((state) => {
    if (state.supported) {
      logInfo('bg', 'permissions', {
        allGranted: state.allGranted,
        missing: state.missing,
        where,
      });
    }
  });
}

api.runtime.onInstalled?.addListener?.(() => {
  logInfo('bg', 'installed', { version: api.runtime.getManifest().version });
  logHostPermissions('installed');
});
api.runtime.onStartup?.addListener?.(() => {
  logInfo('bg', 'startup', { version: api.runtime.getManifest().version });
  logHostPermissions('startup');
});
// Перед выгрузкой service worker дописываем очередь в storage.local:
// иначе последние warn/error могут потеряться между пробуждениями.
// Сама выгрузка тоже логируется: по числу bg.boot видно, выгружалась ли
// страница и просыпалась ли посреди задачи. С активными задачами это warn —
// их конвейеры умрут вместе со страницей (зомби в storage.session).
api.runtime.onSuspend?.addListener?.(() => {
  const jobs = activeJobCount();
  const data = { jobs };
  if (jobs > 0) logWarn('bg', 'suspend', data);
  else logInfo('bg', 'suspend', data);
  void flushLogs();
});

// Будильник keep-alive (Firefox): срабатывание сбрасывает таймер простоя
// event page и будит её после выгрузки. Обработчик перепроверяет очередь задач —
// см. jobs.keepAliveTick (на пробуждении зомби-задачи не «ведутся», будильник
// снимается, чтобы страница не просыпалась вечно).
onKeepAliveTick(() => {
  void keepAliveTick().catch(() => {});
});

if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('unhandledrejection', (event) => {
    logError('bg', 'unhandled_rejection', event?.reason ?? 'unknown');
  });
  globalThis.addEventListener('error', (event) => {
    logError('bg', 'unhandled_error', event?.error ?? event?.message ?? 'unknown');
  });
}

logInfo('bg', 'boot', { version: api.runtime.getManifest().version });
