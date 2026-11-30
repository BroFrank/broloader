// Очистка данных журнала: в отчёт не должны попадать токены, полные URL
// и длинные пользовательские строки. Функции чистые, чтобы их можно было тестировать.

// Точные имена полей: флаги вида hasVisitor/hasApiKey остаются в отчёте,
// а сами значения токенов и названий — нет.
const SENSITIVE_KEY = /^(token|secret|signature|sig|key|api_?key|visitor(Data|Id)?|cookie|authorization|password|pot|title|filename)$/i;
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i;
const MAX_STRING = 300;
const MAX_ARRAY = 10;
const MAX_DEPTH = 4;
const MAX_STACK_LINES = 5;

/**
 * Оставляет от URL только origin и путь. Query и hash могут содержать
 * подпись, visitorData или другие одноразовые токены.
 * @param {string} value
 * @returns {string}
 */
export function redactUrl(value) {
  if (typeof value !== 'string') return value;
  if (value.startsWith('blob:')) return 'blob:[redacted]';
  if (value.startsWith('data:')) return 'data:[redacted]';
  if (!URL_LIKE.test(value)) return value;

  try {
    const url = new URL(value);
    const query = url.search ? '?[redacted]' : '';
    const hash = url.hash ? '#[redacted]' : '';
    return `${url.origin}${url.pathname}${query}${hash}`;
  } catch {
    return '[url]';
  }
}

/**
 * @param {string} value
 * @param {number} [max]
 * @returns {string}
 */
export function truncateString(value, max = MAX_STRING) {
  const text = String(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Сериализует Error в простой объект: стек нужен, но не целиком.
 * @param {unknown} error
 * @returns {Record<string, unknown>}
 */
export function serializeError(error) {
  const value = error && typeof error === 'object' ? error : {};
  const name = typeof value.name === 'string' ? value.name : 'Error';
  const message = typeof value.message === 'string' ? value.message : String(error ?? '');
  const result = {
    name,
    message: truncateString(message),
  };
  if (typeof value.code === 'string') result.code = value.code;
  if (typeof value.stack === 'string') {
    result.stack = value.stack
      .split('\n')
      .slice(0, MAX_STACK_LINES)
      .map((line) => truncateString(line, 240));
  }
  if (value.details && typeof value.details === 'object') {
    result.details = sanitizeValue(value.details);
  }
  return result;
}

/**
 * Приводит произвольные данные к безопасному для JSON виду.
 * @param {unknown} value
 * @param {{ depth?: number, seen?: WeakSet<object> }} [options]
 * @returns {unknown}
 */
export function sanitizeValue(value, { depth = 0, seen = new WeakSet() } = {}) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    return URL_LIKE.test(value) ? redactUrl(value) : truncateString(value);
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function' || typeof value === 'symbol') return null;

  if (value instanceof Error) return serializeError(value);
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (depth >= MAX_DEPTH) return '[max-depth]';
  if (typeof value !== 'object') return truncateString(String(value));

  if (seen.has(value)) return '[circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    const result = value
      .slice(0, MAX_ARRAY)
      .map((item) => sanitizeValue(item, { depth: depth + 1, seen }));
    if (value.length > MAX_ARRAY) result.push(`…${value.length - MAX_ARRAY} more`);
    return result;
  }

  if (value instanceof Map) return `[Map ${value.size}]`;
  if (value instanceof Set) return `[Set ${value.size}]`;

  const result = {};
  for (const [key, item] of Object.entries(value)) {
    const safeKey = truncateString(key, 80);
    if (SENSITIVE_KEY.test(key)) {
      result[safeKey] = '[redacted]';
    } else {
      result[safeKey] = sanitizeValue(item, { depth: depth + 1, seen });
    }
  }
  return result;
}

/**
 * @param {unknown} data
 * @returns {Record<string, unknown> | undefined}
 */
export function sanitizeData(data) {
  if (data === undefined) return undefined;
  if (data instanceof Error) return serializeError(data);
  const safe = sanitizeValue(data);
  if (safe && typeof safe === 'object' && !Array.isArray(safe)) {
    return /** @type {Record<string, unknown>} */ (safe);
  }
  return { value: safe };
}
