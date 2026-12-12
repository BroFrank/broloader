// Лимитер потока debug-событий (разбор лога 10.12, §4): одно и то же scope.event
// пишется не чаще раза в окно. Всплески одинаковых записей (20–30 remount'ов
// за 1,5 с) выедали бюджет кольцевого буфера (256 КБ / 800 записей) за дни,
// выдавливая более раннюю историю.
// Модуль чистый: состояние — внутри замыкания, время передаётся вызывающим.

/**
 * @param {number} windowMs — минимальный интервал между записями одного события.
 * @returns {(scope: string, event: string, now?: number) => boolean}
 *   true — событие можно писать, false — дубль внутри окна.
 */
export function createDebugLimiter(windowMs) {
  const lastAt = new Map();
  return function allowDebug(scope, event, now = Date.now()) {
    const key = `${scope}.${event}`;
    const last = lastAt.get(key);
    if (last !== undefined && now - last < windowMs) return false;
    lastAt.set(key, now);
    return true;
  };
}