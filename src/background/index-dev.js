// Фон, dev-точка входа (T4.3): общая проводка (app.js) плюс журнал —
// кольцевой буфер (log-store), log-сообщения единого канала и
// логирование жизненного цикла (onInstalled/onStartup/onSuspend).
// Всё это в release не попадает: там точка входа — index.js.
import { LOG_MESSAGE } from '../diagnostics/constants.js';
import { initLogging, logError, logInfo, logWarn } from '../shared/log.js';
import { api } from '../shared/platform.js';
import { getHostPermissionState } from '../shared/permissions.js';
import { setExtraMessageHandler } from './app.js';
import { activeJobCount } from './jobs.js';
import { appendLogs, clearLogs, flushLogs, getLogReport } from './log-store.js';

// Собственные записи фона идут сразу в кольцевой буфер storage.local,
// а не через sendMessage в себя же.
initLogging({ context: 'bg', sink: (entries) => appendLogs(entries) });

// Сообщения журнала: контент, offscreen и popup присылают их в фон
// единым каналом; в release-сборе этих обработчиков нет вовсе.
setExtraMessageHandler(async (message, sender) => {
  const senderTabId = Number.isInteger(sender?.tab?.id) ? sender.tab.id : null;
  switch (message.type) {
    case LOG_MESSAGE.APPEND:
      return appendLogs(message.payload?.entries, { tabId: senderTabId });

    case LOG_MESSAGE.FLUSH:
      return flushLogs();

    case LOG_MESSAGE.GET_REPORT:
      return getLogReport({
        page: typeof message.payload?.page === 'string' ? message.payload.page : null,
        videoId: typeof message.payload?.videoId === 'string' ? message.payload.videoId : null,
        viewport: message.payload?.viewport ?? null,
      });

    case LOG_MESSAGE.CLEAR:
      return clearLogs();

    default:
      return undefined;
  }
});

// Состояние host-разрешений фиксируем при установке и старте браузера:
// если что-то не выдано, отчёт покажет это сразу, не дожидаясь, пока
// пользователь заметит пустой UI (docs/troubleshooting.md, риск #8).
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

// Ловушки unhandled errors — только в dev: в release журнал no-op.
if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('unhandledrejection', (event) => {
    logError('bg', 'unhandled_rejection', event?.reason ?? 'unknown');
  });
  globalThis.addEventListener('error', (event) => {
    logError('bg', 'unhandled_error', event?.error ?? event?.message ?? 'unknown');
  });
}

logInfo('bg', 'boot', { version: api.runtime.getManifest().version });