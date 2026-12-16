// Язык интерфейса: только язык браузера (T3.4: оверрайд из настроек удалён).
// setUiLanguage остался для тестов и превью-стенда.
// Таблицы _locales вшиты в бандл: контент-скрипт не может fetch'ить
// chrome-extension:// со страницы, а сборка (esbuild) инлайнит JSON.
import ru from '../../_locales/ru/messages.json' with { type: 'json' };
import en from '../../_locales/en/messages.json' with { type: 'json' };
import { api } from './platform.js';

const TABLES = { ru, en };
const PLACEHOLDER = /\$[A-Z][A-Z0-9_]*\$/g;

let language = '';

/**
 * Ставит язык интерфейса: 'ru'/'en' — оверрайд, '' — язык браузера.
 * @param {string} next
 */
export function setUiLanguage(next) {
  language = typeof next === 'string' && Object.hasOwn(TABLES, next) ? next : '';
}

/**
 * Текущий язык в двухбуквенном виде: оверрайд или язык браузера.
 * @returns {string}
 */
export function getUiLanguage() {
  if (language) return language;
  const value = api?.i18n?.getUILanguage?.();
  return String(value ?? '').slice(0, 2) || 'en';
}

// Подстановка как в chrome.i18n.getMessage: каждый $NAME$ заменяется
// значением из массива по порядку. Работает только для оверрайда —
// нативный путь подставляет сам браузер.
function substitute(message, substitutions) {
  const values = Array.isArray(substitutions)
    ? substitutions
    : substitutions == null ? [] : [substitutions];
  let index = 0;
  return String(message).replace(PLACEHOLDER, (match) => {
    const value = values[index];
    index += 1;
    return value == null ? match : String(value);
  });
}

/**
 * Строка интерфейса по ключу: оверрайд-таблица или chrome.i18n.
 * @param {string} key
 * @param {string[]} [substitutions]
 * @returns {string}
 */
export function getMessage(key, substitutions) {
  const table = TABLES[getUiLanguage()];
  if (table) {
    const entry = table[key];
    return entry?.message ? substitute(entry.message, substitutions) : '';
  }
  return api?.i18n?.getMessage?.(key, substitutions) ?? '';
}