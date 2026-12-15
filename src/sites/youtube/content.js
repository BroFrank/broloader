// Контентный адаптер YouTube. Сейчас initContentSite только монтирует блок
// и портал; подписки на SPA-события, ответ CONTENT_PING и cleanup переедут
// сюда в T2.2 (пока они в content/index.js).
import { initInjector } from './content/injector.js';
import { initPortal } from './content/portal.js';

export function initContentSite() {
  initInjector();
  initPortal();
}