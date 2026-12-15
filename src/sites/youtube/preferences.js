// Внутренние предпочтения контролов YouTube (T3.4): последнее выбранное
// качество. Это не настройка: без UI, без языка и шаблона имени — контролы
// лишь запоминают выбор. storage.local переживает перезапуск браузера;
// чтение для preferredFormat синхронное из кэша, loadPreferences выполняется
// один раз до отображения первого списка.
import { api, promisify } from '../../shared/platform.js';

export const PREFERENCES_KEY = 'youtube:prefs';

const DEFAULT_PREFERENCES = Object.freeze({ lastVideo: '', lastAudio: '' });

const localGet = api?.storage?.local ? promisify((...args) => api.storage.local.get(...args)) : null;
const localSet = api?.storage?.local ? promisify((...args) => api.storage.local.set(...args)) : null;

let cache = { ...DEFAULT_PREFERENCES };
let loadPromise = null;

/**
 * Приводит сохранённое значение к валидным предпочтениям: мусор откатывается
 * на пустые строки, поэтому испорченный storage.local не роняет контролы.
 * @param {Record<string, unknown> | null | undefined} raw
 * @returns {{ lastVideo: string, lastAudio: string }}
 */
export function normalizePreferences(raw) {
  return {
    lastVideo: typeof raw?.lastVideo === 'string' ? raw.lastVideo : '',
    lastAudio: typeof raw?.lastAudio === 'string' ? raw.lastAudio : '',
  };
}

/**
 * Предпочтения без ожидания storage: кэш загрузки или дефолты.
 */
export function cachedPreferences() {
  return cache;
}

/**
 * Читает предпочтения из storage.local один раз и обновляет кэш.
 * @returns {Promise<{ lastVideo: string, lastAudio: string }>}
 */
export function loadPreferences() {
  if (!loadPromise) {
    loadPromise = (async () => {
      if (!localGet) return cache;
      try {
        const stored = await localGet({ [PREFERENCES_KEY]: null });
        cache = normalizePreferences(stored?.[PREFERENCES_KEY]);
      } catch {
        // Пустое или испорченное хранилище — нормальный старт.
        cache = { ...DEFAULT_PREFERENCES };
      }
      return cache;
    })();
  }
  return loadPromise;
}

/**
 * Запоминает выбранный пункт: видео и аудио хранятся по id (`1080p`,
 * `mp3_192`). Кэш обновляется синхронно, запись в storage — лучший efforts.
 * @param {'video'|'audio'} kind
 * @param {string} id
 * @returns {{ lastVideo: string, lastAudio: string }}
 */
export function rememberSelection(kind, id) {
  if (kind !== 'video' && kind !== 'audio') return cache;
  const key = kind === 'video' ? 'lastVideo' : 'lastAudio';
  cache = { ...cache, [key]: String(id) };
  if (localSet) {
    void localSet({ [PREFERENCES_KEY]: cache }).catch(() => {});
  }
  return cache;
}