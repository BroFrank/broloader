// Реестр сайтов: только метаданные и чистые функции.
// Никаких DOM и сетевых импортов — реестр обязан импортироваться из любого
// контекста (popup, тесты, документация) и быть единственным источником
// списка сайтов. Фоновые и контентные адаптеры живут отдельно:
// src/background/sites.js и src/content/sites.js.
import { parseVideoId } from './youtube/url.js';

// Статусы сайта: available — работает; planned — в планах; disabled — выключен.
export const SITE_STATUS = Object.freeze({
  AVAILABLE: 'available',
  PLANNED: 'planned',
  DISABLED: 'disabled',
});

// Паттерны — в формате Chrome match pattern (как content_scripts в манифесте).
// «*://*.youtube.com/*» покрывает www/m/music; localhost и 127.0.0.1 — стенд
// превью tools/preview.js (те же хосты, что допускает url.js).
const YOUTUBE = Object.freeze({
  id: 'youtube',
  name: 'YouTube',
  status: SITE_STATUS.AVAILABLE,
  matches: Object.freeze(['*://*.youtube.com/*', '*://localhost/*', '*://127.0.0.1/*']),
  // Медиа-идентификатор: videoId со страниц /watch и /live;
  // для главной, Shorts и чужих сайтов — null.
  parsePage(url) {
    return parseVideoId(url);
  },
});

export const SITES = Object.freeze([YOUTUBE]);

/**
 * Метаданные сайта по id; неизвестный id — null.
 * @param {string} id
 * @returns {{ id: string, name: string, status: string, matches: string[], parsePage: (url: string) => string|null }|null}
 */
export function getSiteMeta(id) {
  return SITES.find((site) => site.id === id) ?? null;
}

const escapeRe = (value) => value.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

const PATTERN_CACHE = new Map();

// Match pattern → регулярка (семантика Chrome): «*» в схеме — любой
// http/https, «*.» в хосте — любое число поддоменов (включая ноль),
// порт отбрасывается, «*» в пути — что угодно.
function compilePattern(pattern) {
  const split = /^(\*|[a-z][a-z0-9+-]*):\/\/([^/]*)(\/.*)?$/i.exec(pattern);
  if (!split) return null;
  const [, scheme, host, path = '/*'] = split;
  const schemeSource = scheme === '*' ? 'https?' : escapeRe(scheme);
  const hostSource = host.startsWith('*.')
    ? `(?:[^./]+\\.)?${escapeRe(host.slice(2))}`
    : escapeRe(host);
  const pathSource = escapeRe(path).replace(/\*/g, '.*');
  return new RegExp(`^${schemeSource}://${hostSource}${pathSource}$`, 'i');
}

function patternToRegExp(pattern) {
  let compiled = PATTERN_CACHE.get(pattern);
  if (compiled === undefined) {
    compiled = compilePattern(pattern);
    PATTERN_CACHE.set(pattern, compiled);
  }
  return compiled;
}

/**
 * Сайт, которому принадлежит URL (первое совпадение по match pattern),
 * иначе null. Порт намеренно не участвует: match pattern его игнорирует;
 * проверяется только «свой ли это сайт», путь разбирает parsePage.
 * @param {string} url
 * @returns {typeof YOUTUBE|null}
 */
export function getSiteForUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const target = `${parsed.protocol}//${parsed.hostname}${parsed.pathname}`;
  return (
    SITES.find((site) =>
      site.matches.some((pattern) => patternToRegExp(pattern)?.test(target)),
    ) ?? null
  );
}