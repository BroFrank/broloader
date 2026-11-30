// Инъекция блока контролов в страницу YouTube (AGENTS.md §7).
import { logDebug, logInfo, logWarn } from '../shared/log.js';
import { parseVideoId } from '../shared/url.js';
import { mountControls, unmountControls } from './controls.js';
import { removePortal } from './portal.js';

const ANCHOR_ID = 'top-level-buttons-computed';
const FALLBACK_1 = 'actions-inner';
const FALLBACK_2 = 'actions';
const BLOCK_ID = 'broloader-actions';
const WATCH_METADATA = 'ytd-watch-metadata, yt-watch-metadata';
const STARTED_AT = Date.now();

let missingLoggedAt = 0;
let missingCount = 0;
let lastInjectKey = null;

// Якорь — контейнер, в который вставляется блок. Ищем только внутри метаданных
// видео: на странице бывают другие #top-level-buttons-computed (панели, плейлисты).
function findAnchor() {
  const watchMetadata = document.querySelector(WATCH_METADATA);
  const root = watchMetadata ?? document;
  const topButtons = root.querySelector('#' + ANCHOR_ID);

  if (topButtons) {
    const menu = topButtons.closest('ytd-menu-renderer, yt-menu-renderer');
    if (menu) return { element: menu, selector: 'ytd-menu-renderer', topButtons };
    const parent = topButtons.parentElement;
    if (parent) return { element: parent, selector: 'top-buttons-parent', topButtons };
  }

  for (const id of [FALLBACK_1, FALLBACK_2]) {
    const el = root.querySelector('#' + id);
    if (el) return { element: el, selector: `#${id}`, topButtons };
  }
  return { element: null, selector: null, topButtons };
}

function domSnapshot(anchorInfo = null) {
  const watchMetadata = document.querySelector(WATCH_METADATA);
  const root = watchMetadata ?? document;
  return {
    page: `${location.origin}${location.pathname}`,
    videoId: parseVideoId(location.href),
    watchMetadata: Boolean(watchMetadata),
    topButtons: root.querySelectorAll('#' + ANCHOR_ID).length,
    menuRenderers: root.querySelectorAll('ytd-menu-renderer, yt-menu-renderer').length,
    actionsInner: Boolean(root.querySelector('#actions-inner')),
    actions: Boolean(root.querySelector('#actions')),
    anchor: anchorInfo?.selector ?? null,
    blockPresent: Boolean(document.getElementById(BLOCK_ID)),
    bodyChildren: document.body?.children.length ?? 0,
    readyState: document.readyState,
    elapsedMs: Date.now() - STARTED_AT,
  };
}

// Не засоряем журнал: первое предупреждение — через 2 с, дальше не чаще раза в 10 с.
function noteMissingAnchor(anchorInfo) {
  missingCount += 1;
  const now = Date.now();
  if (now - STARTED_AT < 2000) return;
  if (now - missingLoggedAt < 10000) return;
  missingLoggedAt = now;
  logWarn('ui', 'anchor_missing', {
    ...domSnapshot(anchorInfo),
    tries: missingCount,
  });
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
  unmountControls('navigate');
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

  const anchorInfo = findAnchor();
  const anchor = anchorInfo.element;
  if (!anchor) {
    noteMissingAnchor(anchorInfo);
    return false;
  }

  let action = 'created';
  let block = document.getElementById(BLOCK_ID);
  if (block && block.parentElement === anchor) {
    action = 'reused';
    mountControls(block, videoId);
  } else if (block) {
    // Блок остался в старом якоре после перерисовки — переносим, сохраняя состояние.
    action = 'moved';
    anchor.insertBefore(block, anchor.firstChild);
    mountControls(block, videoId);
  } else {
    block = createContainer();
    anchor.insertBefore(block, anchor.firstChild);
    mountControls(block, videoId);
  }

  missingCount = 0;
  const key = `${videoId}|${action}|${anchorInfo.selector}`;
  if (action !== 'reused' && key !== lastInjectKey) {
    lastInjectKey = key;
    logInfo('ui', 'inject', {
      videoId,
      selector: anchorInfo.selector,
      action,
      parentId: anchor.id || null,
      parentTag: anchor.tagName?.toLowerCase() ?? null,
      sinceLoadMs: Date.now() - STARTED_AT,
    });
  } else {
    logDebug('ui', 'inject', { videoId, selector: anchorInfo.selector, action });
  }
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
  logDebug('ui', 'spa', {
    event: event.type,
    videoId: parseVideoId(location.href),
    page: `${location.origin}${location.pathname}`,
  });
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
        if (findAnchor().element) {
          logDebug('ui', 'observer_remount', domSnapshot());
          inject();
        }
        return;
      }
      // Блок есть, но контролы потерялись (например, YouTube очистил children).
      if (block.querySelectorAll('.broloader-trigger').length !== 2) {
        logDebug('ui', 'observer_controls_lost', domSnapshot());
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
    logDebug('ui', 'pageshow', { persisted: Boolean(event.persisted) });
    if (event.persisted) inject();
  });
  startObserver();
  logInfo('ui', 'injector_ready', {
    page: `${location.origin}${location.pathname}`,
    videoId: parseVideoId(location.href),
  });

  // YouTube SPA: document_idle может сработать до готовности кастомных элементов.
  // Polling не пересоздаёт блок: inject() идемпотентен.
  let retries = 0;
  const interval = setInterval(() => {
    retries += 1;
    if (inject()) {
      clearInterval(interval);
    } else if (retries > 100) { // ~20 с быстрых попыток
      clearInterval(interval);
      logWarn('ui', 'retry_exhausted', {
        ...domSnapshot(findAnchor()),
        tries: retries,
      });
      // Редкий сторож на случай, если YouTube отрисовал метаданные позже.
      // Пока якоря нет, anchor_missing раз в 10 с служит пульсом в журнале.
      const slow = setInterval(() => {
        if (inject()) clearInterval(slow);
      }, 5000);
    }
  }, 200);

  // Первая инъекция (если anchor уже готов).
  inject();
}
