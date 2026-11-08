// Имя файла: {title} [{videoId}] {quality}.{ext} (AGENTS.md §10).
const MAX_LENGTH = 180;
const FORBIDDEN = /[\\/:*?"<>|\u0000-\u001f\u007f]/g;

/**
 * Убирает символы, недопустимые в имени файла, и лишние пробелы.
 * @param {unknown} value
 * @returns {string}
 */
export function sanitizeFilenamePart(value) {
  return String(value ?? '')
    .replace(FORBIDDEN, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim();
}

/**
 * Собирает имя файла, сохраняя расширение и укладываясь в лимит длины.
 * @param {{ title?: string, videoId?: string, quality?: string, ext?: string }} options
 * @returns {string}
 */
export function buildFilename({ title, videoId, quality, ext = 'mp4' }) {
  const extension = `.${String(ext).replace(/^\./, '')}`;
  const safeVideoId = sanitizeFilenamePart(videoId);
  const safeQuality = sanitizeFilenamePart(quality);
  const tailParts = [safeVideoId ? `[${safeVideoId}]` : '', safeQuality].filter(Boolean);
  const tail = tailParts.join(' ');
  const titleRoom = Math.max(1, MAX_LENGTH - extension.length - (tail ? tail.length + 1 : 0));
  let safeTitle = sanitizeFilenamePart(title);
  if (!safeTitle) safeTitle = safeVideoId || 'video';
  if (safeTitle.length > titleRoom) safeTitle = safeTitle.slice(0, titleRoom).trim();

  const name = [safeTitle, tail].filter(Boolean).join(' ');
  return `${name}${extension}`;
}
