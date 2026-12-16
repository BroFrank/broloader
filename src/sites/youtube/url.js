// Разбор ссылок YouTube: контролам нужен только videoId (AGENTS.md §5.9).
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * Возвращает videoId для /watch?v=… и /live/…, иначе null.
 * Shorts в MVP не поддерживаются (docs/sites/youtube.md), поэтому молча игнорируются.
 * @param {string} href
 * @returns {string|null}
 */
export function parseVideoId(href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }

  const host = url.hostname.replace(/^www\.|^m\./, '');
  // localhost — стенд tools/preview.js: он отдаёт макет страницы с тем же путём /watch.
  const isYouTube = host === 'youtube.com' || host === 'music.youtube.com';
  const isPreview = host === 'localhost' || host === '127.0.0.1';
  if (!isYouTube && !isPreview) return null;

  const fromQuery = url.pathname === '/watch' ? url.searchParams.get('v') : null;
  if (fromQuery && VIDEO_ID.test(fromQuery)) return fromQuery;

  const live = /^\/live\/([A-Za-z0-9_-]{11})$/.exec(url.pathname);
  return live ? live[1] : null;
}
