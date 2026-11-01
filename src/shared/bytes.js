// Единый формат размеров (AGENTS.md §9.3): база 1024, подпись «МБ».
export const BYTES_PER_MIB = 1024 * 1024;

/**
 * Крупные размеры показываются целыми («118 МБ»), мелкие — с одним знаком
 * («5,4 МБ»): так подписи совпадают с эталоном из PLAN.md §2.4.
 * @param {number} bytes
 * @param {{ locale?: string, unit?: string }} [options]
 * @returns {string}
 */
export function formatMegabytes(bytes, { locale = 'ru-RU', unit = 'МБ' } = {}) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  const value = bytes / BYTES_PER_MIB;
  const text = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 0,
    maximumFractionDigits: value >= 10 ? 0 : 1,
  }).format(value);
  return unit ? `${text} ${unit}` : text;
}
