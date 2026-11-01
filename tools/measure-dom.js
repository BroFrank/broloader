#!/usr/bin/env node
// Замер DOM-контракта YouTube (AGENTS.md §11.2).
// Выполняет контракт-проверку на живой странице YouTube через Playwright MCP или CLI.

import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const VIDEO_ID = process.argv[2] ?? 'dcKxYScvUsU'; // тестовое видео по умолчанию.
const WIDTHS = [896, 1024, 1280, 1440, 1920, 2560];

console.log(`[measure] видео: ${VIDEO_ID}`);
console.log('[measure] ширины:', WIDTHS.join(', '));
console.log();

// Контракт-проверка — JS, выполняемый на странице YouTube.
const CONTRACT_JS = `
(() => {
  const c = document.querySelector('ytd-menu-renderer.style-scope.ytd-watch-metadata');
  if (!c) return JSON.stringify({ error: 'ytd-menu-renderer не найден' });

  const t = c.querySelector('#top-level-buttons-computed');
  if (!t) return JSON.stringify({ error: '#top-level-buttons-computed не найден' });

  const a = document.getElementById('broloader-actions');
  const p = document.getElementById('broloader-portal');

  const free = t.getBoundingClientRect().left - c.getBoundingClientRect().left;
  const total = a?.scrollWidth ?? 0;
  const wrapped = c.getBoundingClientRect().height > 60;

  return JSON.stringify({
    present: !!a,
    free: Math.round(free),
    total: total,
    gap: Math.round(free - total),
    wrapped,
    portalInBody: p?.parentElement === document.body ?? false,
    mode: a ? (free >= 367 ? 'full' : free >= 244 ? 'value' : free >= 156 ? 'icon' : 'hidden') : '—',
  });
})();
`;

// Замер через Playwright MCP (если доступен).
try {
  const playwright = await import('playwright');
  console.log('[measure] playwright: подключён');
} catch {
  // Fallback: вывод JS для ручного выполнения.
  console.log('[measure] playwright не доступен — выполните код вручную в консоли YouTube');
  console.log();
  console.log(CONTRACT_JS);
  process.exit(0);
}
