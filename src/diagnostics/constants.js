// Константы диагностического журнала (AGENTS.md §10.1). Живут здесь, а не в
// shared/constants.js, чтобы release-сборка (T4.2) не тянула в бандл log-ключи
// и сообщения журнала.

// Префикс console-зеркала журнала.
export const LOG_PREFIX = 'broloader';

// Сообщения журнала в едином канале (shared/messaging.js): контент/offscreen/
// popup присылают записи в фон, фон пишет их в storage.local кольцевым буфером.
export const LOG_MESSAGE = Object.freeze({
  APPEND: 'log_append',
  FLUSH: 'log_flush',
  GET_REPORT: 'get_log_report',
  CLEAR: 'clear_logs',
});

// Ключи storage.local: кольцевой буфер (головка, чанки, ошибки) и флаг
// подробного журнала.
export const LOG_KEYS = Object.freeze({
  DEBUG: 'debug',
  HEAD: 'log:head',
  CHUNK_PREFIX: 'log:chunk:',
  ERRORS: 'log:errors',
});