// Единственный канал сообщений расширения (AGENTS.md §5.8).
// Запрос: { type, payload }, ответ: { ok: true, data } либо { ok: false, error }.
import { BroLoaderError, ERROR_CODES, fromErrorPayload, toErrorPayload } from './errors.js';
import { api, isFirefox, promisify } from './platform.js';

const DEFAULT_TIMEOUT_MS = 8000;

const sendRuntimeMessage = promisify((...args) => api.runtime.sendMessage(...args));
// api?.tabs: вне расширения (Node-тесты) api равен null — модуль обязан
// импортироваться без падения (см. shared/platform.js).
const tabsQuery = api?.tabs ? promisify((...args) => api.tabs.query(...args)) : null;
const tabsSendMessage = api?.tabs ? promisify((...args) => api.tabs.sendMessage(...args)) : null;

// Есть ли tabs-транспорт. В offscreen-документе Chrome поддерживается только
// runtime, и медиа-мост ретранслирует запросы к вкладке через фон (ADR-19,
// background/media-source.js).
export const canSendToTab = Boolean(tabsSendMessage);

// Список вкладок кэшируется: прогресс идёт часто, а tabs.query на каждый
// процент — лишняя нагрузка. 30 секунд достаточно, чтобы пережить одну задачу.
// Кэш сбрасывается и на события вкладок: вкладка, открытая (или ушедшая с
// YouTube) в пределах TTL, иначе не попадала в рассылку — потерянный
// терминальный broadcast оставлял контрол в «busy» (разбор лога 12.12).
const TAB_CACHE_MS = 30_000;
let tabCache = { at: 0, ids: [] };

function invalidateTabCache() {
  tabCache = { at: 0, ids: [] };
}

if (api?.tabs) {
  api.tabs.onCreated?.addListener?.(invalidateTabCache);
  api.tabs.onRemoved?.addListener?.(invalidateTabCache);
  api.tabs.onUpdated?.addListener?.((_tabId, changeInfo) => {
    if (changeInfo?.url !== undefined) invalidateTabCache();
  });
}

/**
 * @typedef {{ type: string, payload?: Record<string, unknown> }} Request
 * @typedef {{ ok: true, data: unknown } | { ok: false, error: { code: string, message: string } }} Response
 */

function withTimeout(promise, timeoutMs) {
  if (!timeoutMs) return promise;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new BroLoaderError(ERROR_CODES.TIMEOUT, `фон не ответил за ${timeoutMs} мс`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// Отправитель всегда получает либо данные, либо BroLoaderError с кодом.
export async function sendToBackground(type, payload = {}, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  let response;
  try {
    response = await withTimeout(sendRuntimeMessage({ type, payload }), timeoutMs);
  } catch (error) {
    if (error instanceof BroLoaderError) throw error;
    // Chrome так сообщает об отсутствии слушателя в фоне.
    throw new BroLoaderError(ERROR_CODES.NO_RECEIVER, error?.message ?? 'фон недоступен');
  }
  if (!response || typeof response !== 'object') {
    throw new BroLoaderError(ERROR_CODES.NO_RECEIVER, 'фон вернул пустой ответ');
  }
  if (response.ok !== true) throw fromErrorPayload(response.error);
  return response.data;
}

/**
 * Отправляет запрос в content script конкретной вкладки и разворачивает
 * конверт { ok, data | error }. Нужен фоновому резолву InnerTube со страницы.
 * @param {number} tabId
 * @param {string} type
 * @param {Record<string, unknown>} [payload]
 * @param {{ timeoutMs?: number }} [options]
 */
export async function sendToTab(tabId, type, payload = {}, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!tabsSendMessage) {
    throw new BroLoaderError(ERROR_CODES.NO_RECEIVER, 'tabs API недоступен');
  }
  let response;
  try {
    response = await withTimeout(tabsSendMessage(tabId, { type, payload }), timeoutMs);
  } catch (error) {
    if (error instanceof BroLoaderError) throw error;
    throw new BroLoaderError(ERROR_CODES.NO_RECEIVER, error?.message ?? 'вкладка недоступна');
  }
  if (!response || typeof response !== 'object') {
    throw new BroLoaderError(ERROR_CODES.NO_RECEIVER, 'вкладка вернула пустой ответ');
  }
  if (response.ok !== true) throw fromErrorPayload(response.error);
  return response.data;
}

/**
 * Рассылает сообщение во все вкладки YouTube. В отличие от runtime.sendMessage,
 * tabs.sendMessage гарантированно доходит до content script и в Firefox.
 * @param {{ type: string, payload?: Record<string, unknown> }} message
 */
export async function broadcastToTabs(message) {
  if (!tabsQuery || !tabsSendMessage) return;
  try {
    if (Date.now() - tabCache.at > TAB_CACHE_MS) {
      const tabs = await tabsQuery({
        url: ['*://www.youtube.com/*', '*://music.youtube.com/*'],
      });
      tabCache = {
        at: Date.now(),
        ids: (Array.isArray(tabs) ? tabs : [])
          .map((tab) => tab?.id)
          .filter((id) => Number.isInteger(id)),
      };
    }
  } catch {
    return;
  }

  await Promise.allSettled(
    tabCache.ids.map((id) => tabsSendMessage(id, message)),
  );
}

async function respond(handler, message, sender) {
  try {
    const data = await handler(message, sender);
    return { ok: true, data: data ?? null };
  } catch (error) {
    return { ok: false, error: toErrorPayload(error) };
  }
}

/**
 * Регистрирует обработчик запросов в текущем контексте.
 * Handler может быть async; исключение превращается в ответ с кодом ошибки.
 * skip позволяет не отвечать на сообщения, которые обработает другой
 * контекст расширения (в Chrome STAGED_* напрямую забирает offscreen,
 * поэтому фон не должен перехватывать их и отвечать за него).
 * @param {(message: Request, sender: unknown) => unknown | Promise<unknown>} handler
 * @param {{ skip?: (message: Request, sender: unknown) => boolean }} [options]
 */
export function onMessage(handler, options = {}) {
  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return undefined;
    if (options.skip?.(message, sender)) return undefined;
    // Firefox понимает промис, Chrome — только sendResponse + return true.
    if (isFirefox) return respond(handler, message, sender);
    respond(handler, message, sender).then(sendResponse, (error) => {
      sendResponse({ ok: false, error: toErrorPayload(error) });
    });
    return true;
  });
}
