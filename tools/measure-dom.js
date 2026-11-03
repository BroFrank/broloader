#!/usr/bin/env node
// Печатает контракт-проверку DOM-контракта YouTube (AGENTS.md §11.2).
// Скрипт нужно вставить в консоль страницы YouTube с загруженным расширением:
// Playwright/DevTools не запускаются автоматически, чтобы не тянуть зависимость.

const VIDEO_ID = process.argv[2] ?? 'dcKxYScvUsU';
const WIDTHS = [896, 1024, 1280, 1440, 1920, 2560];

console.log(`[measure] видео: ${VIDEO_ID}`);
console.log('[measure] ширины для ручной проверки:', WIDTHS.join(', '));
console.log('[measure] откройте https://www.youtube.com/watch?v=' + VIDEO_ID);
console.log('[measure] и выполните код ниже в консоли DevTools:');
console.log();

console.log(`
(() => {
  const c = document.querySelector('ytd-menu-renderer.style-scope.ytd-watch-metadata');
  if (!c) return { error: 'ytd-menu-renderer не найден' };

  const t = c.querySelector('#top-level-buttons-computed');
  if (!t) return { error: '#top-level-buttons-computed не найден' };

  const a = document.getElementById('broloader-actions');
  const portals = document.querySelectorAll('#broloader-portal');
  const free = t.getBoundingClientRect().left - c.getBoundingClientRect().left;
  const total = a?.scrollWidth ?? 0;

  return {
    present: !!a,
    free: Math.round(free),
    total,
    gap: Math.round(free - total),
    wrapped: c.getBoundingClientRect().height > 60,
    modes: [...document.querySelectorAll('.broloader-trigger')].map((el) => el.dataset.mode),
    portalCount: portals.length,
    portalInBody: portals[0]?.parentElement === document.body,
    beforeButtons: a && t ? !!(a.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING) : false,
  };
})()
`.trim());
