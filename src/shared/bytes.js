// Единый формат размеров (AGENTS.md §9.3): база 1024, подпись «МБ»,
// а от одного гибабайта — «ГБ» (иначе 4,4 ГБ печатается как «4 500 МБ»).
export const BYTES_PER_MIB = 1024 * 1024;
export const BYTES_PER_GIB = 1024 * BYTES_PER_MIB;

const DEFAULT_UNITS = Object.freeze({ mib: 'МБ', gib: 'ГБ' });

/**
 * Крупные размеры показываются целыми («118 МБ»), мелкие — с одним знаком
 * («5,4 МБ»): так подписи совпадают с эталоном из docs/sites/youtube.md.
 * @param {number} bytes
 * @param {{ locale?: string, units?: { mib: string, gib: string } }} [options]
 * @returns {string}
 */
export function formatDataSize(bytes, { locale = 'ru-RU', units = DEFAULT_UNITS } = {}) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  const gib = bytes >= BYTES_PER_GIB;
  const value = bytes / (gib ? BYTES_PER_GIB : BYTES_PER_MIB);
  const text = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 0,
    maximumFractionDigits: value >= 10 ? 0 : 1,
  }).format(value);
  const unit = gib ? units.gib : units.mib;
  return unit ? `${text} ${unit}` : text;
}