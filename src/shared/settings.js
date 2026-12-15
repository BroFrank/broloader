// Настройки расширения: storage.sync — переживают перезапуск браузера (PLAN.md фаза 7).
// Чтение для UI и фона синхронное из кэша (cachedSettings): ни контролы, ни фон
// не ждут storage при первой отрисовке. Кэш обновляется при загрузке и на
// storage.onChanged, поэтому все контексты видят одно и то же значение.
import { DEFAULT_FILENAME_TEMPLATE } from './filename.js';
import { api, promisify } from './platform.js';

export const SETTINGS_KEY = 'settings';

// Значения настроек, общие для popup, контролов и фона.
// В списке высокое качество сверху, как у видео (порядок массива
// попадает в список без сортировки в UI).
export const AUDIO_BITRATES = Object.freeze([320, 192, 128]);
export const DEFAULT_AUDIO_ID = 'mp3_192';
export const VIDEO_QUALITY_LABELS = Object.freeze(['1080p', '720p', '480p', '360p', '240p']);
export const LANGUAGES = Object.freeze(['ru', 'en']);
export const MAX_TEMPLATE_LENGTH = 200;

export const DEFAULT_SETTINGS = Object.freeze({
  defaultVideo: '1080p',
  defaultAudio: DEFAULT_AUDIO_ID,
  filenameTemplate: DEFAULT_FILENAME_TEMPLATE,
  // '' — язык браузера; 'ru'/'en' — оверрайд интерфейса.
  language: '',
});

const syncGet = api?.storage?.sync ? promisify((...args) => api.storage.sync.get(...args)) : null;
const syncSet = api?.storage?.sync ? promisify((...args) => api.storage.sync.set(...args)) : null;

let cache = null;
const listeners = new Set();
let watchRegistered = false;

/**
 * Приводит сохранённое значение к валидным настройкам: мусор откатывается
 * на дефолт, поэтому испорченный storage.session/sync не роняет интерфейс.
 * @param {Record<string, unknown> | null | undefined} raw
 * @returns {{ defaultVideo: string, defaultAudio: string, filenameTemplate: string, language: string }}
 */
export function normalizeSettings(raw) {
  const settings = { ...DEFAULT_SETTINGS };

  const video = String(raw?.defaultVideo ?? '');
  if (VIDEO_QUALITY_LABELS.includes(video)) settings.defaultVideo = video;

  const audio = String(raw?.defaultAudio ?? '');
  if (AUDIO_BITRATES.some((bitrate) => audio === `mp3_${bitrate}`)) settings.defaultAudio = audio;

  const template = String(raw?.filenameTemplate ?? '').trim();
  if (template && template.length <= MAX_TEMPLATE_LENGTH) settings.filenameTemplate = template;

  const language = String(raw?.language ?? '');
  if (LANGUAGES.includes(language)) settings.language = language;

  return settings;
}

/**
 * Настройки без ожидания storage: кэш загрузки или дефолты.
 */
export function cachedSettings() {
  return cache ?? DEFAULT_SETTINGS;
}

/**
 * Читает настройки из storage.sync и обновляет кэш.
 * @returns {Promise<ReturnType<typeof normalizeSettings>>}
 */
export async function getSettings() {
  if (!syncGet) {
    cache = { ...DEFAULT_SETTINGS };
    return cache;
  }
  try {
    const stored = await syncGet({ [SETTINGS_KEY]: null });
    cache = normalizeSettings(stored?.[SETTINGS_KEY]);
  } catch {
    // Пустое или испорченное хранилище — нормальный старт.
    cache = { ...DEFAULT_SETTINGS };
  }
  return cache;
}

/**
 * Сохраняет часть настроек: слияние с кэшем, валидация, запись в storage.sync.
 * @param {Record<string, unknown>} patch
 */
export async function setSettings(patch) {
  const next = normalizeSettings({ ...cachedSettings(), ...patch });
  cache = next;
  if (syncSet) {
    try {
      await syncSet({ [SETTINGS_KEY]: next });
    } catch {
      // Кэш уже обновлён: запись в storage — лучший efforts-вариант.
    }
  }
  for (const listener of listeners) listener(next);
  return next;
}

/**
 * Подписка на изменения настроек (свои и из других контекстов).
 * Слушатель storage.onChanged регистрируется лениво: в Node-тестах API нет.
 * @param {(settings: ReturnType<typeof normalizeSettings>) => void} callback
 * @returns {() => void} отписка
 */
export function onSettingsChange(callback) {
  listeners.add(callback);
  if (!watchRegistered && api?.storage?.onChanged) {
    watchRegistered = true;
    api.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'sync') return;
      const change = changes?.[SETTINGS_KEY];
      if (!change || !('newValue' in change)) return;
      cache = normalizeSettings(change.newValue);
      for (const listener of listeners) listener(cache);
    });
  }
  return () => listeners.delete(callback);
}