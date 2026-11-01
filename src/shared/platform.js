// Единая точка доступа к WebExtension API: в Firefox есть browser, в Chrome — chrome.
// Обёртки, скрывающие callback-стиль Chrome, появятся в shared/messaging.js.
export const api = globalThis.browser ?? globalThis.chrome;
export const isFirefox = typeof globalThis.browser !== 'undefined';
