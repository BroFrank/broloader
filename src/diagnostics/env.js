// Окружение для отчёта: версия, браузер, локаль, страница.
// Значения не секретные; URL очищается от query.
import { api } from '../shared/platform.js';
import { redactUrl } from './redact.js';

function browserFromUserAgent() {
  const userAgent = globalThis.navigator?.userAgent ?? '';
  const match = /(Firefox|Edg|Chrome|Chromium)\/([\d.]+)/i.exec(userAgent);
  return match ? `${match[1]} ${match[2]}` : 'unknown';
}

/**
 * @param {{ page?: string|null, videoId?: string|null, viewport?: { width: number, height: number, dpr: number }|null }} [extra]
 * @returns {Promise<Record<string, unknown>>}
 */
export async function collectLogEnvironment(extra = {}) {
  let browser = 'unknown';
  try {
    const info = await api.runtime.getBrowserInfo?.();
    if (info?.name) browser = `${info.name} ${info.version ?? ''}`.trim();
  } catch {
    // Chrome не предоставляет getBrowserInfo
  }
  if (browser === 'unknown') browser = browserFromUserAgent();

  let version = '';
  try {
    version = api.runtime.getManifest().version;
  } catch {
    // вне расширения
  }

  let locale = '';
  try {
    locale = api.i18n.getUILanguage();
  } catch {
    locale = globalThis.navigator?.language ?? '';
  }

  const page = extra.page ? redactUrl(extra.page) : null;
  const viewport = extra.viewport
    ? {
        width: Math.round(extra.viewport.width),
        height: Math.round(extra.viewport.height),
        dpr: Number(extra.viewport.dpr) || 1,
      }
    : null;

  return {
    ...extra,
    page,
    viewport,
    version,
    browser,
    platform: globalThis.navigator?.platform ?? '',
    locale,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    generatedAt: Date.now(),
  };
}
