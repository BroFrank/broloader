// Host permissions (docs/architecture.md): паттерны из manifest host_permissions
// должны быть выданы, иначе фон не вытащит googlevideo и youtube.com, и
// загрузки умрут сетевой ошибкой. Проверка поштучная: отчёт должен говорить,
// какой именно паттерн не выдан, а не просто «что-то».
import { api, promisify } from './platform.js';

const containsFn = api?.permissions?.contains
  ? promisify((...args) => api.permissions.contains(...args))
  : null;
const requestFn = api?.permissions?.request
  ? promisify((...args) => api.permissions.request(...args))
  : null;

/**
 * Host-паттерны из манифеста: манифест — единственный источник правды
 * о наборе разрешений (AGENTS.md §3), список здесь не дублируется.
 * @returns {string[]}
 */
export function manifestHostPatterns() {
  try {
    const list = api?.runtime?.getManifest?.().host_permissions;
    return Array.isArray(list) ? list.filter((pattern) => typeof pattern === 'string' && pattern) : [];
  } catch {
    return [];
  }
}

/**
 * Состояние host-разрешений. supported — есть ли у браузера API разрешений;
 * allGranted — выданы ли все паттерны манифеста; missing — какие именно нет.
 * Без API (вне расширения) UI не блокируем: считаем, что выданы.
 * @returns {Promise<{ supported: boolean, allGranted: boolean, missing: string[] }>}
 */
export async function getHostPermissionState() {
  const patterns = manifestHostPatterns();
  if (patterns.length === 0 || !containsFn) {
    return { supported: false, allGranted: true, missing: [] };
  }
  // Один общий вызов быстрее для частного случая «всё выдано»; при отказе
  // проходим поштучно, чтобы назвать недостающий паттерн.
  try {
    if (await containsFn({ origins: patterns })) {
      return { supported: true, allGranted: true, missing: [] };
    }
  } catch {
    // Сбой одного вызова не должен прятать картину — идём поштучно.
  }
  const missing = [];
  for (const pattern of patterns) {
    let granted = false;
    try {
      granted = Boolean(await containsFn({ origins: [pattern] }));
    } catch {
      granted = false;
    }
    if (!granted) missing.push(pattern);
  }
  return { supported: true, allGranted: false, missing };
}

/**
 * Запрашивает host-паттерны (по умолчанию — все из манифеста). Разрешается
 * решением пользователя в диалоге браузера: Firefox покажет диалог, если
 * что-то не выдано; если всё выдано — true без диалога.
 * @param {string[]} [patterns]
 * @returns {Promise<boolean>}
 */
export async function requestHostPatterns(patterns) {
  const list = Array.isArray(patterns) && patterns.length > 0 ? patterns : manifestHostPatterns();
  if (list.length === 0 || !requestFn) return false;
  try {
    return Boolean(await requestFn({ origins: list }));
  } catch {
    return false;
  }
}