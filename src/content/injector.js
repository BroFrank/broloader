// Инъекция блока контролов в страницу YouTube (AGENTS.md §7).

const ANCHOR_ID = 'top-level-buttons-computed';
const FALLBACK_1 = 'actions-inner';
const FALLBACK_2 = 'actions';
const BLOCK_ID = 'broloader-actions';
const PORTAL_ID = 'broloader-portal';

// Якорь — контейнер, в который вставляется блок. Проверяет, что это ytd-menu-renderer
// внутри ytd-watch-metadata (под плеером). На странице может быть несколько
// #top-level-buttons-computed (engagement panel, primary info) — берём только правильный.
function findAnchor() {
  const watchMetadata = document.querySelector('ytd-watch-metadata');
  if (watchMetadata) {
    const topButtons = watchMetadata.querySelector('#' + ANCHOR_ID);
    if (topButtons) {
      const parent = topButtons.parentElement;
      if (parent && parent.tagName === 'YTD-MENU-RENDERER') return parent;
    }
  }
  for (const id of [FALLBACK_1, FALLBACK_2]) {
    const el = document.getElementById(id);
    if (el) return el;
  }
  return null;
}

// Удаляет старый блок и портал для идемпотентности.
function cleanup() {
  const oldBlock = document.getElementById(BLOCK_ID);
  if (oldBlock) oldBlock.remove();
  const oldPortal = document.getElementById(PORTAL_ID);
  if (oldPortal) oldPortal.remove();
}

// Создаёт пустой контейнер для контролов.
function createContainer() {
  cleanup();
  const container = document.createElement('div');
  container.id = BLOCK_ID;
  // flex: 0 0 auto, order: -1 (первый ребёнок), margin-right: 8px.
  container.style.cssText = 'display:flex;gap:8px;margin-right:8px;order:-1;flex:0 0 auto;';
  return container;
}

// Вставляет блок в якорь. Если якоря нет — тихий выход.
function inject() {
  const anchor = findAnchor();
  if (!anchor) {
    return false;
  }
  const container = createContainer();
  // Вставляем первым ребёнком (слева от кнопок лайков).
  anchor.insertBefore(container, anchor.firstChild);
  return true;
}

// Debounce для resize: пересчёт режимов не чаще 150 мс.
let resizeTimer = null;
function onResize() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    // Пересчёт режимов делегируется controls.js через событие.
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
    // При уходе со страницы — удаляем блок и портал.
    cleanup();
    return;
  }
  // yt-navigate-finish и другие — пересоздаём блок.
  inject();
}

// MutationObserver: если якорь переместился или удалился (A/B тесты).
let observer = null;
function startObserver() {
  if (observer) return; // уже запущен.
  observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      // Если блок был удалён — пересоздаём.
      const block = document.getElementById(BLOCK_ID);
      if (!block && findAnchor()) inject();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

// Инициализация injector. Вызывается из content/index.js.
export function initInjector() {
  // Слушаем SPA-события через window (они всплывают).
  for (const event of SPA_EVENTS) {
    window.addEventListener(event, onSpaEvent);
  }

  // Resize — пересчёт режимов.
  window.addEventListener('resize', onResize);

  // MutationObserver для A/B-разметки.
  startObserver();

  // YouTube SPA: document_idle fires на пустом HTML, кастомные элементы рендерятся позже.
  // Polling по anchor (ytInitialData ставится раньше DOM — не используем как триггер).
  let retries = 0;
  const interval = setInterval(() => {
    retries++;
    if (findAnchor()) {
      clearInterval(interval);
      inject();
    } else if (retries > 100) { // ~20 с — выход.
      clearInterval(interval);
    }
  }, 200);

  // Первая инъекция (если anchor уже готов).
  inject();
}
