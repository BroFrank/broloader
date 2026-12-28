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
console.log('[measure] ожидание: |likeHeight - pillHeight| <= 1, |likeTop - pillTop| <= 1,');
console.log('[measure] |likeBottom - pillBottom| <= 1, |likeCenter - pillCenter| <= 1');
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

  // Высота пилюль против высоты кнопок действий (контракт T2.7): первые
  // видимые button/yt-button-shape/a и первая пилюля, округление до 0,5 px.
  const half = (value) => (value === null || value === undefined ? null : Math.round(value * 2) / 2);
  const likeBtn = t.querySelector('button, yt-button-shape, a');
  const pill = a?.querySelector('.broloader-trigger');
  const likeRect = likeBtn?.getBoundingClientRect();
  const pillRect = pill?.getBoundingClientRect();
  const likeHeight = likeRect?.height ?? null;
  const pillHeight = pillRect?.height ?? null;
  const likeTop = likeRect?.top ?? null;
  const pillTop = pillRect?.top ?? null;
  const likeBottom = likeRect?.bottom ?? null;
  const pillBottom = pillRect?.bottom ?? null;
  const likeCenter = likeRect ? (likeRect.top + likeRect.bottom) / 2 : null;
  const pillCenter = pillRect ? (pillRect.top + pillRect.bottom) / 2 : null;
  const delta = (aValue, bValue) => half(aValue !== null && bValue !== null ? aValue - bValue : null);

  return {
    present: !!a,
    free: Math.round(free),
    total,
    gap: Math.round(free - total),
    wrapped: c.getBoundingClientRect().height > 60,
    containerHeight: Math.round(c.getBoundingClientRect().height),
    likeHeight: half(likeHeight),
    pillHeight: half(pillHeight),
    heightDelta: delta(likeHeight, pillHeight),
    likeTop: half(likeTop),
    pillTop: half(pillTop),
    topDelta: delta(likeTop, pillTop),
    likeBottom: half(likeBottom),
    pillBottom: half(pillBottom),
    bottomDelta: delta(likeBottom, pillBottom),
    likeCenter: half(likeCenter),
    pillCenter: half(pillCenter),
    centerDelta: delta(likeCenter, pillCenter),
    modes: [...document.querySelectorAll('.broloader-trigger')].map((el) => el.dataset.mode),
    portalCount: portals.length,
    portalInBody: portals[0]?.parentElement === document.body,
    beforeButtons: a && t ? !!(a.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING) : false,
  };
})()
`.trim());
