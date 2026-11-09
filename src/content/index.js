// Content script страницы просмотра YouTube.
import { MESSAGE } from '../shared/constants.js';
import { fetchPlayerResponse } from '../shared/innertube.js';
import { onMessage } from '../shared/messaging.js';
import { initInjector } from './injector.js';
import { initPortal } from './portal.js';

const MARKER_ATTRIBUTE = 'data-broloader';

// Маркер подтверждает загрузку контент-скрипта.
document.documentElement.setAttribute(MARKER_ATTRIBUTE, 'active');

// InnerTube-запрос выполняет страница: из extension-origin YouTube отдаёт 403.
// Фон просит player этим сообщением, сам решает, что качать, и кэширует ответ.
onMessage(async (message) => {
  if (message.type !== MESSAGE.PLAYER_FETCH) return null;
  return fetchPlayerResponse(message.payload?.videoId);
});

// Инъекция блока и контролов: injector сам монтирует контролы,
// когда появляется якорь, и переживает SPA-переходы без пересоздания.
initInjector();
initPortal();
