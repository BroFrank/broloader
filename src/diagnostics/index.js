// Единый журнал расширения.
// warn/error и ключевые события пишутся всегда в кольцевой буфер storage.local
// через фон; debug — только при флаге. В консоль журнал дублируется лишь в debug,
// чтобы обычная работа оставалась тихой (AGENTS.md §10).
// Модуль живёт в src/diagnostics (T4.1); фасад для потребителей —
// src/shared/log.js, в release-сборке его подменяет noop.js (T4.2).
import { LOG_KEYS, LOG_MESSAGE, LOG_PREFIX } from './constants.js';
import { api, promisify } from '../shared/platform.js';
import { sanitizeData, serializeError } from './redact.js';
import { createDebugLimiter } from './throttle.js';

const FLUSH_DELAY_MS = 500;
const FLUSH_BATCH = 20;
const RETRY_DELAY_MS = 2000;
const RETRY_LIMIT = 2;
const QUEUE_LIMIT = 500;
// Потолок debug-потока (разбор лога 10.12, §4): одно и то же scope.event не чаще
// раза в секунду. Всплески одинаковых записей выедали бюджет кольца за дни.
// warn/error и ключевые переходы проходят без ограничений.
const DEBUG_MIN_INTERVAL_MS = 1000;
const allowDebug = createDebugLimiter(DEBUG_MIN_INTERVAL_MS);

let context = typeof globalThis.window === 'undefined' ? 'bg' : 'page';
let sink = null;
let sequence = 0;
let queue = [];
let retryQueue = [];
let retryCount = 0;
let flushTimer = null;
let retryTimer = null;
let debugEnabled = null;
let loading = null;
let listenersReady = false;
let sessionId = '';

const readLocal = promisify((...args) => api.storage.local.get(...args));
const writeLocal = promisify((...args) => api.storage.local.set(...args));

function createId() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch {
    // crypto может быть недоступен в старом окружении
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

sessionId ||= createId();

async function loadDebugFlag() {
  try {
    const stored = await readLocal({ [LOG_KEYS.DEBUG]: false });
    return stored?.[LOG_KEYS.DEBUG] === true;
  } catch {
    return false;
  }
}

export function isDebugEnabled() {
  if (debugEnabled !== null) return Promise.resolve(debugEnabled);
  loading ??= loadDebugFlag().then((value) => {
    debugEnabled = value;
    loading = null;
    return value;
  });
  return loading;
}

export async function setDebug(value) {
  debugEnabled = value === true;
  try {
    await writeLocal({ [LOG_KEYS.DEBUG]: debugEnabled });
  } catch {
    // настройка не критична для работы
  }
}

function consoleMirror(entry) {
  void isDebugEnabled()
    .then((enabled) => {
      if (!enabled) return;
      const method = console[entry.lvl] ?? console.log;
      method(`[${LOG_PREFIX}:${entry.scope}] ${entry.event}`, entry.data ?? '');
    })
    .catch(() => {});
}

function makeEntry(level, scope, event, data) {
  const payload = data instanceof Error ? serializeError(data) : sanitizeData(data);
  const entry = {
    t: Date.now(),
    seq: (sequence += 1),
    sid: sessionId,
    ctx: context,
    lvl: level,
    scope: String(scope ?? 'app'),
    event: String(event ?? 'message'),
  };
  if (payload !== undefined) entry.data = payload;
  return entry;
}

function postToBackground(batch) {
  if (!api?.runtime?.sendMessage) return false;
  try {
    const result = api.runtime.sendMessage({
      type: LOG_MESSAGE.APPEND,
      payload: { entries: batch },
    });
    if (result && typeof result.catch === 'function') result.catch(() => scheduleRetry(batch));
    return true;
  } catch {
    return false;
  }
}

function scheduleRetry(batch) {
  if (retryCount >= RETRY_LIMIT) {
    retryQueue = [];
    retryCount = 0;
    return;
  }
  retryCount += 1;
  retryQueue = batch.slice(-100);
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    flushLog();
  }, RETRY_DELAY_MS);
}

function flushNow() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (queue.length === 0 && retryQueue.length === 0) return;
  const batch = [...retryQueue, ...queue];
  retryQueue = [];
  queue = [];

  if (sink) {
    try {
      Promise.resolve(sink(batch)).catch(() => {
        // Фон не смог записать — не зацикливаемся, журнал best-effort.
      });
    } catch {
      // sink синхронный и упал: запись потеряется, работа продолжится.
    }
    return;
  }

  if (!postToBackground(batch)) scheduleRetry(batch);
}

function scheduleFlush(immediate = false) {
  if (immediate) {
    flushNow();
    return;
  }
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushNow();
  }, FLUSH_DELAY_MS);
}

function enqueue(entry) {
  queue.push(entry);
  if (queue.length > QUEUE_LIMIT) queue.splice(0, queue.length - QUEUE_LIMIT);
  if (queue.length >= FLUSH_BATCH || entry.lvl === 'error') scheduleFlush(true);
  else scheduleFlush(false);
}

function record(level, scope, event, data) {
  const entry = makeEntry(level, scope, event, data);
  enqueue(entry);
  consoleMirror(entry);
}

export function logDebug(scope, event, data) {
  if (!allowDebug(scope, event)) return;
  if (debugEnabled === true) {
    record('debug', scope, event, data);
  } else if (debugEnabled === null) {
    void isDebugEnabled().then((enabled) => {
      if (enabled) record('debug', scope, event, data);
    });
  }
}

export const logInfo = (scope, event, data) => record('info', scope, event, data);
export const logWarn = (scope, event, data) => record('warn', scope, event, data);
export const logError = (scope, event, data) => record('error', scope, event, data);

/**
 * Ошибка с отдельным полем error: удобно для отчёта.
 * @param {string} scope
 * @param {string} event
 * @param {unknown} error
 * @param {Record<string, unknown>} [data]
 */
export function logErrorFrom(scope, event, error, data = {}) {
  record('error', scope, event, { ...data, error: serializeError(error) });
}

// Совместимость с прежним API: log(scope, message).
export const log = (scope, event, data) => logInfo(scope, event, data);

/**
 * @param {{ context?: string, sink?: (entries: Array<Record<string, unknown>>) => unknown, session?: string }} [options]
 */
export function initLogging({ context: nextContext, sink: nextSink, session } = {}) {
  if (nextContext) context = nextContext;
  if (nextSink) sink = nextSink;
  if (session) sessionId = session;

  if (listenersReady) return;
  listenersReady = true;

  try {
    api?.storage?.onChanged?.addListener?.((changes, area) => {
      if (area !== 'local' || !changes?.[LOG_KEYS.DEBUG]) return;
      debugEnabled = changes[LOG_KEYS.DEBUG].newValue === true;
    });
  } catch {
    // storage недоступен в тестах и при выгрузке расширения
  }

  try {
    api?.runtime?.onSuspend?.addListener?.(() => flushLog());
  } catch {
    // Chrome не всегда даёт onSuspend
  }

  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('pagehide', () => flushLog());
    globalThis.addEventListener('beforeunload', () => flushLog());
  }
}

export function flushLog() {
  flushNow();
}

export function getLogContext() {
  return context;
}
