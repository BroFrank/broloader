// Портал списка: div#broloader-portal в document.body с position: fixed.
const PORTAL_ID = 'broloader-portal';

/**
 * Удаляет портал из body (AGENTS.md §5.7).
 */
export function removePortal() {
  const portal = document.getElementById(PORTAL_ID);
  if (portal) portal.remove();
}

/**
 * Создаёт пустой портал в body. Вызывается controls.js при открытии списка.
 */
export function createPortal() {
  let portal = document.getElementById(PORTAL_ID);
  if (portal) return portal; // уже существует.

  portal = document.createElement('div');
  portal.id = PORTAL_ID;
  portal.setAttribute('role', 'listbox');
  portal.style.cssText = `position:fixed;z-index:2147483000;visibility:hidden;opacity:0;transition:opacity .15s ease,transform .15s ease;pointer-events:none;`;

  // Добавляем в body (AGENTS.md §6.3).
  document.body.appendChild(portal);
  return portal;
}

/**
 * Позиционирует портал относительно триггер-кнопки.
 * @param {HTMLElement} trigger — кнопка combobox.
 */
export function positionPortal(trigger) {
  const portal = document.getElementById(PORTAL_ID);
  if (!portal || !trigger) return;

  const rect = trigger.getBoundingClientRect();
  const viewportW = window.innerWidth;
  const viewportH = window.innerHeight;

  // Ширина портала — не меньше ширины триггер и не больше вьюпорта.
  portal.style.width = `${Math.min(Math.max(rect.width, 200), viewportW - 8)}px`;

  // По горизонтали: прижим к левому краю вьюпорта.
  let left = rect.left;
  if (left < 4) left = 4;
  if (left + portal.offsetWidth > viewportW - 4) {
    left = viewportW - portal.offsetWidth - 4;
  }

  // По вертикали: сначала под триггером, при нехватке — над.
  const spaceBelow = viewportH - rect.bottom;
  const spaceAbove = rect.top;
  const neededHeight = Math.max(spaceBelow, 150);

  if (spaceBelow >= neededHeight) {
    portal.style.top = `${rect.bottom + 4}px`;
  } else if (spaceAbove >= neededHeight) {
    portal.style.top = `${rect.top - neededHeight}px`;
  } else {
    // Не хватает места ни сверху, ни снизу — показываем наверху экрана.
    portal.style.top = '4px';
  }

  portal.style.left = `${left}px`;
}

/**
 * Удаляет портал при уходе со страницы (pagehide).
 */
export function initPortal() {
  window.addEventListener('pagehide', () => {
    removePortal();
  });
}
