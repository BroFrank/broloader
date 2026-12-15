// Content script страницы просмотра YouTube.
import { MESSAGE } from '../shared/constants.js';
import { fetchPlayerResponse } from '../sites/youtube/innertube.js';
import { initLogging, logError, logInfo } from '../shared/log.js';
import { onMessage } from '../shared/messaging.js';
import { api } from '../shared/platform.js';
import { parseVideoId } from '../sites/youtube/url.js';
import { initInjector } from '../sites/youtube/content/injector.js';
import { initPortal } from '../sites/youtube/content/portal.js';

initLogging({ context: 'content' });

const MARKER_ATTRIBUTE = 'data-broloader';

// Маркер подтверждает загрузку контент-скрипта.
document.documentElement.setAttribute(MARKER_ATTRIBUTE, 'active');

logInfo('content', 'boot', {
  page: `${location.origin}${location.pathname}`,
  videoId: parseVideoId(location.href),
  readyState: document.readyState,
  marker: true,
});

// InnerTube-запрос выполняет страница: из extension-origin YouTube отдаёт 403.
// Фон просит player этим сообщением, сам решает, что качать, и кэширует ответ.
// force пробрасывается в цепочку: повторный резолв после 403 обязан
// обойти кэши страницы и получить свежие ссылки, а не те же устаревшие.
onMessage(async (message) => {
  if (message.type === MESSAGE.PLAYER_FETCH) {
    return fetchPlayerResponse(message.payload?.videoId, {
      force: message.payload?.force === true,
    });
  }
  if (message.type === MESSAGE.CONTENT_PING) {
    return {
      active: true,
      page: `${location.origin}${location.pathname}`,
      videoId: parseVideoId(location.href),
      marker: document.documentElement.getAttribute(MARKER_ATTRIBUTE) === 'active',
    };
  }
  return null;
});

// Необработанные ошибки страницы не должны теряться между перезагрузками.
// Ловим только свои файлы: чужие ошибки YouTube забили бы журнал.
const EXTENSION_ORIGIN = api.runtime.getURL('');

function isExtensionError(event) {
  return String(event?.filename ?? '').startsWith(EXTENSION_ORIGIN);
}

function isExtensionRejection(reason) {
  return String(reason?.stack ?? '').includes(EXTENSION_ORIGIN);
}

window.addEventListener('error', (event) => {
  if (!isExtensionError(event)) return;
  logError('content', 'unhandled_error', event?.error ?? event?.message ?? 'unknown');
});
window.addEventListener('unhandledrejection', (event) => {
  if (!isExtensionRejection(event?.reason)) return;
  logError('content', 'unhandled_rejection', event?.reason ?? 'unknown');
});

// Инъекция блока и контролов: injector сам монтирует контролы,
// когда появляется якорь, и переживает SPA-переходы без пересоздания.
initInjector();
initPortal();
