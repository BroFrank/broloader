// Имя файла: {title} [{videoId}] {quality}.{ext} (AGENTS.md §10).
// Шаблон дефолтный и единственный (T3.4: настройка удалена); параметр template
// в buildFilename оставлен для тестов. Токены {title}, {videoId}, {quality},
// {ext}; неизвестные токены остаются в имени как есть.
export const DEFAULT_FILENAME_TEMPLATE = '{title} [{videoId}] {quality}.{ext}';
const TOKEN = /\{(title|videoId|quality|ext)\}/g;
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
 * @param {{ title?: string, videoId?: string, quality?: string, ext?: string, template?: string }} options
 * @returns {string}
 */
export function buildFilename({ title, videoId, quality, ext = 'mp4', template = DEFAULT_FILENAME_TEMPLATE }) {
  const extension = `.${String(ext).replace(/^\./, '')}`;
  const safeVideoId = sanitizeFilenamePart(videoId);
  const safeQuality = sanitizeFilenamePart(quality);
  const safeTemplate = String(template ?? '').trim();

  // Пустой шаблон (поле очищено в настройках) — дефолтный формат.
  // Произвольный шаблон: токены заменяются, остальное имя целиком санитизируется.
  // Хвост «[videoId] quality» при этом не защищён — это цена настраиваемости.
  if (safeTemplate && safeTemplate !== DEFAULT_FILENAME_TEMPLATE) {
    const values = {
      title: sanitizeFilenamePart(title) || safeVideoId || 'video',
      videoId: safeVideoId,
      quality: safeQuality,
      ext: String(ext).replace(/^\./, ''),
    };
    const name = safeTemplate.replace(TOKEN, (token, key) => values[key] ?? token);
    return sanitizeFilenamePart(name).slice(0, MAX_LENGTH) || `video${extension}`;
  }

  const tailParts = [safeVideoId ? `[${safeVideoId}]` : '', safeQuality].filter(Boolean);
  const tail = tailParts.join(' ');
  const titleRoom = Math.max(1, MAX_LENGTH - extension.length - (tail ? tail.length + 1 : 0));
  let safeTitle = sanitizeFilenamePart(title);
  if (!safeTitle) safeTitle = safeVideoId || 'video';
  if (safeTitle.length > titleRoom) safeTitle = safeTitle.slice(0, titleRoom).trim();

  const name = [safeTitle, tail].filter(Boolean).join(' ');
  return `${name}${extension}`;
}
