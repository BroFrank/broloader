// Инъекция блока контролов в страницу YouTube (AGENTS.md §7).
import { parseVideoId } from '../shared/url.js';
import { mountControls, unmountControls } from './controls.js';
import { removePortal } from './portal.js';

const ANCHOR_ID = 'top-level-buttons-computed';
const FALLBACK_1 = 'actions-inner';
const FALLBACK_2 = 'actions';
const BLOCK_ID = 'broloader-actions';
const WATCH_METADATA = 'ytd-watch-metadata, yt-watch-metadata';

// Якорь — контейнер, в который вставляется блок. Ищем только внутри метаданных
// видео: на странице бывают другие #top-level-buttons-computed (панели, плейлисты).
// Меню может быть обёрнуто, поэтому поднимаемся до ytd-menu-renderer, а не
// проверяем прямой parentElement.
function findAnchor() {
  const watchMetadata = document.querySelector(WATCH_METADATA);
  const root = watchMetadata ?? document;

  const topButtons = root.querySelector('#' + ANCHOR_ID);
  if (topButtons) {
    const menu = topButtons.closest('ytd-menu-renderer, yt-menu-renderer');
    if (menu) return menu;
    const parent = topButtons.parentElement;
    if (parent) return parent;
  }

  for (const id of [FALLBACK_1, FALLBACK_2]) {
    const el = root.querySelector('#' + id);
    if (el) return el;
  }
  return null;
}

function createContainer() {
  const container = document.createElement('div');
  container.id = BLOCK_ID;
  // flex: 0 0 auto, order: -1 (первый ребёнок), margin-right: 8px.
  // display/gap задаются в style.css, чтобы режим hidden мог скрыть блок.
  container.style.cssText = 'margin-right:8px;order:-1;flex:0 0 auto;';
  return container;
}

// Удаляет блок и портал. Вызывается только при уходе со страницы,
// чтобы не стирать уже смонтированные контролы на каждом SPA-событии.
function cleanup() {
  unmountControls();
  const oldBlock = document.getElementById(BLOCK_ID);
  if (oldBlock) oldBlock.remove();
  removePortal();
}

// Гарантирует, что блок есть в правильном якоре и контролы смонтированы.
// Повторные вызовы безопасны: существующий блок не пересоздаётся.
function inject() {
  // На главной, в поиске и в Shorts контролы не нужны (PLAN.md Q5).
  const videoId = parseVideoId(location.href);
  if (!videoId) return false;

  const anchor = findAnchor();
  if (!anchor) return false;

  let block = document.getElementById(BLOCK_ID);
  if (block && block.parentElement === anchor) {
    mountControls(block, videoId);
    return true;
  }

  // Блок остался в старом якоре после перерисовки — переносим, сохраняя состояние.
  if (block) {
    anchor.insertBefore(block, anchor.firstChild);
    mountControls(block, videoId);
    return true;
  }

  block = createContainer();
  anchor.insertBefore(block, anchor.firstChild);
  mountControls(block, videoId);
  return true;
}

// Debounce для resize: пересчёт режимов не чаще 150 мс.
let resizeTimer = null;
function onResize() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    document.dispatchEvent(new CustomEvent('broloader:resize'));
  }, 150);
}

// SPA-события YouTube: переходы между видео, обновление данных.
const SPA_EVENTS = [
  'yt-navigate-start',
  'yt-navigate-finish',
  'yt-page-data-updated',
  'yt-player-updated',
];

function onSpaEvent(event) {
  if (event.type === 'yt-navigate-start') {
    cleanup();
    return;
  }
  // yt-navigate-finish и обновления плеера: блок не пересоздаём,
  // только проверяем, что он на месте и контролы смонтированы.
  inject();
}

// MutationObserver: если блок или якорь перерисовались (A/B тесты, SPA).
let observer = null;
let observerScheduled = false;
function startObserver() {
  if (observer) return;
  observer = new MutationObserver(() => {
    if (observerScheduled) return;
    observerScheduled = true;
    requestAnimationFrame(() => {
      observerScheduled = false;
      const block = document.getElementById(BLOCK_ID);
      if (!block) {
        if (findAnchor()) inject();
        return;
      }
      // Блок есть, но контролы потерялись (например, YouTube очистил children).
      if (block.querySelectorAll('.broloader-trigger').length !== 2) {
        mountControls(block, parseVideoId(location.href));
      }
    });
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

// Инициализация injector. Вызывается из content/index.js.
export function initInjector() {
  for (const event of SPA_EVENTS) {
    window.addEventListener(event, onSpaEvent);
  }

  window.addEventListener('resize', onResize);
  // Назад/вперёд из bfcache: content script заново не запускается,
  // а pagehide успел снять контролы.
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) inject();
  });
  startObserver();

  // YouTube SPA: document_idle может сработать до готовности кастомных элементов.
  // Polling не пересоздаёт блок: inject() идемпотентен.
  let retries = 0;
  const interval = setInterval(() => {
    retries += 1;
    if (inject()) {
      clearInterval(interval);
    } else if (retries > 100) { // ~20 с — тихий выход.
      clearInterval(interval);
    }
  }, 200);

  // Первая инъекция (если anchor уже готов).
  inject();
}
