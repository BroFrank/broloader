// Реестр контентных адаптеров: по одному на сайт, для content/index.js.
// Контентный адаптер монтирует контролы сайта, отвечает на сообщения
// сайта (PLAYER_FETCH, CONTENT_PING) и умеет убирать их; фоновые и
// popup-модули в него не попадают. Контракт — T2.2, проводка в
// content/index.js — T2.4.
import {
  cleanupContentSite,
  handleContentMessage,
  initContentSite,
} from '../sites/youtube/content.js';

const ADAPTERS = Object.freeze({
  youtube: Object.freeze({
    init: initContentSite,
    handleMessage: handleContentMessage,
    cleanup: cleanupContentSite,
  }),
});

/**
 * Контентный адаптер сайта по id; неизвестный id — null.
 * @param {string} id
 */
export function getContentSite(id) {
  return ADAPTERS[id] ?? null;
}