// Портал списка: один div#broloader-portal в document.body с position: fixed.
// Вынесен из ytd-menu-renderer, у которого overflow: hidden auto (AGENTS.md §6.3).

const PORTAL_ID = 'broloader-portal';

/**
 * Создаёт (или возвращает существующий) портал в body.
 * @returns {HTMLElement}
 */
export function createPortal() {
  let portal = document.getElementById(PORTAL_ID);
  if (portal) return portal;

  portal = document.createElement('div');
  portal.id = PORTAL_ID;
  portal.setAttribute('role', 'listbox');
  document.body.appendChild(portal);
  return portal;
}

/**
 * Показывает портал и позиционирует его относительно триггера.
 * @param {HTMLElement} trigger
 */
export function showPortal(trigger) {
  const portal = createPortal();
  portal.dataset.open = 'true';
  positionPortal(trigger);
  return portal;
}

/**
 * Скрывает портал и очищает список.
 */
export function hidePortal() {
  const portal = document.getElementById(PORTAL_ID);
  if (!portal) return;
  portal.dataset.open = 'false';
  portal.replaceChildren();
}

/**
 * Позиционирует портал: под триггером, при нехватке места — над ним,
 * с клэмпом по вьюпорту по обеим осям.
 * @param {HTMLElement} trigger
 */
export function positionPortal(trigger) {
  const portal = document.getElementById(PORTAL_ID);
  if (!portal || !trigger || !trigger.isConnected) return;

  const rect = trigger.getBoundingClientRect();
  const viewportW = window.innerWidth;
  const viewportH = window.innerHeight;
  const maxWidth = Math.max(120, viewportW - 8);

  // Ширина не меньше 200 px для читаемых пунктов, но не шире вьюпорта.
  // Минимум 260 px: пункт с подписью сверх лимита («MP3 320 · 244 МБ ·
  // длиннее 2 ч») не должен обрезаться, но не шире вьюпорта.
  const width = Math.min(Math.max(Math.round(rect.width), 260), maxWidth);
  portal.style.width = `${width}px`;

  // Высота считается после заполнения списка; CSS ограничивает её вьюпортом.
  const height = portal.getBoundingClientRect().height;

  const maxLeft = Math.max(4, viewportW - width - 4);
  const left = Math.min(Math.max(4, rect.left), maxLeft);

  let top = rect.bottom + 4;
  if (top + height > viewportH - 4) {
    const above = rect.top - 4 - height;
    top = above >= 4 ? above : Math.max(4, viewportH - height - 4);
  }

  portal.style.left = `${left}px`;
  portal.style.top = `${top}px`;
}

/**
 * Удаляет портал (уход со страницы, размонтирование контролов).
 */
export function removePortal() {
  const portal = document.getElementById(PORTAL_ID);
  if (portal) portal.remove();
}

/**
 * Страховка на pagehide: портал не должен пережить страницу.
 */
export function initPortal() {
  window.addEventListener('pagehide', removePortal);
}
