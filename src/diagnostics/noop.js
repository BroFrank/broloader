// No-op журнал для release-сборки (T4.2): те же экспорты, что и
// diagnostics/index.js, но ничего не пишет в storage, не шлёт сообщений и не
// держит таймеров. Release-сборка подменяет этим файлом src/shared/log.js
// через alias esbuild — места вызова это не затрагивает.
export function logDebug() {}

export const logInfo = () => {};
export const logWarn = () => {};
export const logError = () => {};

export function logErrorFrom() {}

// Совместимость со старым API: log(scope, message).
export const log = () => {};

export function initLogging() {}

export function flushLog() {}

// Журнала нет — подробный режим бессмысленен.
export function isDebugEnabled() {
  return false;
}

export async function setDebug() {}

// Контекста нет: записи никуда не пишутся.
export function getLogContext() {
  return null;
}