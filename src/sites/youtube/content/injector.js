// Инъекция блока контролов в страницу YouTube (AGENTS.md §7).
import { logDebug, logInfo, logWarn } from '../../../shared/log.js';
import { parseVideoId } from '../url.js';
import { mountControls, recalculateModeForBlock, unmountControls } from './controls.js';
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

// Полная уборка выполнена: отложенные проходы и SPA-события блок не
// смонтируют заново. Сбрасывается в initInjector (повторный init после
// cleanup допустим).
let tornDown = false;

// Состояние polling'а. Не стартует без videoId: раньше он крутился на главной
// и в Shorts и писал ложный retry_exhausted (разбор лога 10.12, §3).
let pollTimer = null;
let pollSlowTimer = null;
let pollRetries = 0;
let pollSucceeded = false;

// Якорь валиден, только если он видим (AGENTS.md §7): ytd-watch-metadata на
// главной и каналах существует как скрытый шаблон, его #actions-inner имеет
// высоту 0 — монтаж в такой шаблон оставлял контролы невидимыми до перезагрузки.
function isVisible(element) {
  return Boolean(element) && element.getBoundingClientRect().height > 0;
}

// Якорь — контейнер, в который вставляется блок. Ищем только внутри метаданных
// видео: на странице бывают другие #top-level-buttons-computed (панели, плейлисты).
// primary — настоящий якорь с #top-level-buttons-computed; fallback-строка
// без кнопок годится, но считать её окончательной нельзя (см. inject()).
function findAnchor() {
  const watchMetadata = document.querySelector(WATCH_METADATA);
  const root = watchMetadata ?? document;
  const topButtons = root.querySelector('#' + ANCHOR_ID);

  if (isVisible(topButtons)) {
    const menu = topButtons.closest('ytd-menu-renderer, yt-menu-renderer');
    if (menu) return { element: menu, selector: 'ytd-menu-renderer', topButtons, primary: true };
    const parent = topButtons.parentElement;
    if (parent) return { element: parent, selector: 'top-buttons-parent', topButtons, primary: true };
  }

  // Fallback'ы тоже только видимые: скрытый шаблон не считается якорем.
  for (const id of [FALLBACK_1, FALLBACK_2]) {
    const el = root.querySelector('#' + id);
    if (isVisible(el)) return { element: el, selector: `#${id}`, topButtons, primary: false };
  }
  return { element: null, selector: null, topButtons, primary: false };
}

function domSnapshot(anchorInfo = null) {
  const watchMetadata = document.querySelector(WATCH_METADATA);
  const root = watchMetadata ?? document;
  const topButtons = root.querySelector('#' + ANCHOR_ID);
  return {
    page: `${location.origin}${location.pathname}`,
    videoId: parseVideoId(location.href),
    watchMetadata: Boolean(watchMetadata),
    topButtons: root.querySelectorAll('#' + ANCHOR_ID).length,
    topButtonsVisible: isVisible(topButtons),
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
function noteMissingAnchor(anchorInfo, reason) {
  missingCount += 1;
  const now = Date.now();
  if (now - STARTED_AT < 2000) return;
  if (now - missingLoggedAt < 10000) return;
  missingLoggedAt = now;
  logWarn('ui', 'anchor_missing', {
    ...domSnapshot(anchorInfo),
    reason,
    tries: missingCount,
  });
}

function createContainer() {
  const container = document.createElement('div');
  container.id = BLOCK_ID;
  // flex: 0 0 auto, order: -1 (первый ребёнок), margin-right: 8px.
  // width: fit-content — в блочном fallback-контейнере блок иначе растягивается
  // на всю ширину, и замер режима («влезает ли он») всегда даёт hidden.
  // display/gap задаются в style.css, чтобы режим hidden мог скрыть блок.
  container.style.cssText = 'margin-right:8px;order:-1;flex:0 0 auto;width:fit-content;';
  return container;
}

// Удаляет блок и портал. Вызывается только при уходе со страницы,
// чтобы не стирать уже смонтированные контролы на каждом SPA-событии.
function cleanup() {
  unmountControls('navigate');
  const oldBlock = document.getElementById(BLOCK_ID);
  if (oldBlock) oldBlock.remove();
  removePortal();
  // Новое видео: polling должен иметь право стартовать заново.
  pollSucceeded = false;
  // Пересозданный блок — новое событие: запись в журнал должна повториться.
  lastInjectKey = null;
}

// Полная уборка (контентный адаптер): блок, контролы, портал, polling,
// наблюдатель. Отличается от cleanup() на переходах тем, что гасит всё
// живое и запрещает отложенным проходам смонтировать блок заново.
export function cleanupInjector() {
  tornDown = true;
  cleanup();
  stopPolling();
  observer?.disconnect();
  observer = null;
  observerScheduled = false;
}

// Гарантирует, что блок есть в правильном якоре и контролы смонтированы.
// Повторные вызовы безопасны: существующий блок не пересоздаётся.
function inject() {
  // На главной, в поиске и в Shorts контролы не нужны (docs/sites/youtube.md).
  const videoId = parseVideoId(location.href);
  if (!videoId) return false;

  const anchorInfo = findAnchor();
  const anchor = anchorInfo.element;
  if (!anchor) {
    noteMissingAnchor(anchorInfo, 'no_anchor');
    return false;
  }

  // Видео есть, а видимого #top-level-buttons-computed нет: блок сидит в
  // fallback'е или вовсе не смонтирован. Раньше fallback «прикрывал» это,
  // и ui.anchor_missing в журнале не появлялся ни разу (разбор лога 10.12, §3).
  if (!anchorInfo.primary) {
    noteMissingAnchor(anchorInfo, 'no_top_buttons');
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
    // Старый якорь мог быть скрытым шаблоном: режим пересчитываем по новому.
    recalculateModeForBlock(block);
  } else {
    block = createContainer();
    anchor.insertBefore(block, anchor.firstChild);
    mountControls(block, videoId);
  }

  // Счётчик «попыток без якоря» обнуляем только при полном успехе:
  // иначе tries в сторожевых событиях врал бы после монтажа во fallback.
  if (anchorInfo.primary) missingCount = 0;
  // Запись в журнал — только при смене состояния (разбор лога 10.12, §4): повторный
  // inject() с тем же ключом (всплеск observer, тик polling) молчит.
  // Раньше каждая пачка мутаций писала debug-запись и выедала бюджет кольца.
  const key = `${videoId}|${action}|${anchorInfo.selector}`;
  if (key !== lastInjectKey) {
    lastInjectKey = key;
    const payload = {
      videoId,
      selector: anchorInfo.selector,
      action,
      parentId: anchor.id || null,
      parentTag: anchor.tagName?.toLowerCase() ?? null,
      sinceLoadMs: Date.now() - STARTED_AT,
    };
    if (action === 'reused') logDebug('ui', 'inject', payload);
    else logInfo('ui', 'inject', payload);
  }
  // Монтаж только во fallback — временный успех: настоящий якорь
  // (#top-level-buttons-computed) может появиться позже. Polling при этом
  // не гасим, иначе он останавливается ровно в неправильный момент.
  return anchorInfo.primary;
}

// Debounce для resize: пересчёт режимов не чаще 150 мс.
let resizeTimer = null;
function onResize() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    document.dispatchEvent(new CustomEvent('broloader:resize'));
  }, 150);
}

// Polling ждёт настоящий якорь. Стартует только при наличии videoId: на
// главной и в Shorts раньше крутились 100 попыток (~20 с) и писали ложный
// retry_exhausted — сторожевой сигнал тонул в шуме (разбор лога 10.12, §3).
function startPolling() {
  if (pollTimer || pollSlowTimer || pollSucceeded) return;
  if (!parseVideoId(location.href)) return;
  pollRetries = 0;
  pollTimer = setInterval(() => {
    pollRetries += 1;
    if (inject()) {
      stopPolling();
      pollSucceeded = true;
    } else if (pollRetries > 100) { // ~20 с быстрых попыток
      clearInterval(pollTimer);
      pollTimer = null;
      logWarn('ui', 'retry_exhausted', {
        ...domSnapshot(findAnchor()),
        tries: pollRetries,
      });
      // Редкий сторож на случай, если YouTube отрисовал метаданные позже.
      // Пока якоря нет, anchor_missing раз в 10 с служит пульсом в журнале.
      pollSlowTimer = setInterval(() => {
        if (inject()) {
          stopPolling();
          pollSucceeded = true;
        }
      }, 5000);
    }
  }, 200);
}

function stopPolling() {
  clearInterval(pollTimer);
  pollTimer = null;
  clearInterval(pollSlowTimer);
  pollSlowTimer = null;
}

// SPA-события YouTube: переходы между видео, обновление данных.
const SPA_EVENTS = [
  'yt-navigate-start',
  'yt-navigate-finish',
  'yt-page-data-updated',
  'yt-player-updated',
];

function onSpaEvent(event) {
  if (tornDown) return;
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
  // Переход на watch-страницу со страницы без видео: polling ещё не запускался.
  startPolling();
}

// MutationObserver: блок или якорь перерисовались (A/B тесты, SPA).
// Коалесинг + троттлинг (разбор лога 10.12, §4): всплеск мутаций на watch-странице
// (20–30 за 1,5 с) раньше прогонял findAnchor()/inject() на каждом кадре,
// и каждый прогон писал debug-запись. Теперь — не больше одного прохода за
// OBSERVER_MIN_INTERVAL_MS; последняя мутация всплеска гарантированно
// обрабатывается (отложенный проход), страницы без видео inject() не дёргают.
const OBSERVER_MIN_INTERVAL_MS = 250;
let observer = null;
let observerScheduled = false;
let lastObserverPass = 0;

function scheduleObserverPass() {
  if (observerScheduled) return;
  const wait = Math.max(0, OBSERVER_MIN_INTERVAL_MS - (Date.now() - lastObserverPass));
  observerScheduled = true;
  setTimeout(() => {
    observerScheduled = false;
    if (tornDown) return;
    lastObserverPass = Date.now();
    // Главная, Shorts, поиск: видео нет, блок не монтируется — мутации не важны.
    if (!parseVideoId(location.href)) return;
    inject();
  }, wait);
}

function startObserver() {
  if (observer) return;
  observer = new MutationObserver(() => scheduleObserverPass());
  observer.observe(document.body, { childList: true, subtree: true });
}

// Инициализация injector. Вызывается из content/index.js.
export function initInjector() {
  tornDown = false;
  for (const event of SPA_EVENTS) {
    window.addEventListener(event, onSpaEvent);
  }

  window.addEventListener('resize', onResize);
  // Назад/вперёд из bfcache: content script заново не запускается,
  // а pagehide успел снять контролы.
  window.addEventListener('pageshow', (event) => {
    logDebug('ui', 'pageshow', { persisted: Boolean(event.persisted) });
    if (event.persisted) {
      inject();
      startPolling();
    }
  });
  startObserver();
  logInfo('ui', 'injector_ready', {
    page: `${location.origin}${location.pathname}`,
    videoId: parseVideoId(location.href),
  });

  // YouTube SPA: document_idle может сработать до готовности кастомных элементов.
  // Polling не пересоздаёт блок: inject() идемпотентен.
  // Первая инъекция (если anchor уже готов), затем polling при наличии videoId.
  inject();
  startPolling();
}
