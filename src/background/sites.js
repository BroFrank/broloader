// Реестр фоновых адаптеров: по одному на сайт, для кода фона (jobs.js).
// Адаптер — набор функций, которые фон понимает про сайт независимо:
// resolvePlayer, buildFormatOptions, findOption и т.п. (контракт — T2.2).
// Метаданные сайтов берутся из src/sites/index.js — он адаптеров не знает.
import * as youtubeAdapter from '../sites/youtube/background.js';

const ADAPTERS = Object.freeze({
  youtube: youtubeAdapter,
});

/**
 * Фоновый адаптер сайта по id; неизвестный id — null.
 * @param {string} id
 */
export function getBackgroundSite(id) {
  return ADAPTERS[id] ?? null;
}