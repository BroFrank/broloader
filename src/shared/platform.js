// Единая точка доступа к WebExtension API: в Firefox есть browser, в Chrome — chrome.
export const api = globalThis.browser ?? globalThis.chrome;

// В Firefox browser.* сразу возвращает promise, в Chrome — только callback.
// Проверяем схему URL: Chromium 156 тоже выставляет globalThis.browser,
// поэтому наличие namespace больше не признак браузера.
export const isFirefox = api.runtime.getURL('').startsWith('moz-extension://');

// Обёртка над callback-API Chrome. Firefox получает вызов без callback.
export function promisify(fn) {
  return (...args) => {
    if (isFirefox) return fn(...args);
    return new Promise((resolve, reject) => {
      fn(...args, (value) => {
        // lastError читается только внутри callback — иначе Chrome его теряет.
        const error = api.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve(value);
      });
    });
  };
}
