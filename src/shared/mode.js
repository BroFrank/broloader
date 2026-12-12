// Выбор режима блока по свободному месту с гистерезисом (AGENTS.md §7.1,
// разбор лога 10.12, пункт 8). Текст статуса в контроле меняется на несколько
// пикселов, и без гистерезиса блок колебался full↔compact на границе: свободное
// место плавает (замеры 298 px и 394 px на одном видео), каждый замер мог
// перевернуть режим. Чистая функция — тесты в test/mode.test.js.

// Запас, при котором режим остаётся текущим (или выбирается заново).
export const RESERVE_STAY = 12;
// Запас, при котором compact поднимается обратно в full: больше RESERVE_STAY,
// чтобы блок не прыгал вверх-вниз в узкой полосе между порогами.
export const RESERVE_UP = 24;

/**
 * @param {string|undefined} previous текущий режим блока ('full'|'compact'|'hidden')
 * @param {{ full: number, compact: number }} slack свободное место по каждому режиму
 * @returns {'full'|'compact'|'hidden'}
 */
export function pickMode(previous, slack) {
  // Из compact в full — только с запасом RESERVE_UP (гистерезис):
  // в полосе 12–23 px compact держится, даже если full туда влезает.
  if (previous === 'compact') {
    if (slack.full >= RESERVE_UP) return 'full';
    return slack.compact >= RESERVE_STAY ? 'compact' : 'hidden';
  }
  // Остальные режимы (full, hidden, первый расчёт) выбираются заново.
  if (slack.full >= RESERVE_STAY) return 'full';
  if (slack.compact >= RESERVE_STAY) return 'compact';
  return 'hidden';
}