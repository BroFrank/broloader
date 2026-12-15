// Реестр контентных адаптеров: по одному на сайт, для content/index.js.
// Контентный адаптер монтирует контролы сайта и умеет убирать их;
// сетевые и фоновые модули в него не попадают.
import { initContentSite } from '../sites/youtube/content.js';

const ADAPTERS = Object.freeze({
  youtube: Object.freeze({ init: initContentSite }),
});

/**
 * Контентный адаптер сайта по id; неизвестный id — null.
 * @param {string} id
 */
export function getContentSite(id) {
  return ADAPTERS[id] ?? null;
}