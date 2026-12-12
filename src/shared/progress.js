// Сглаживание прогресса для UI (разбор лога 10.12, пункт 8): показанный процент
// движется к целевому монотонно и не подпрыгивает больше чем на maxStep за шаг —
// переход стадии (загрузка → сохранение) не должен прыгать с 1 % сразу на 96 %.
// Троттл прогресс-сообщений фона (250 мс) уже ограничивает частоту, а
// сглаживание убирает ступеньки. Чистая функция — тесты в test/progress.test.js.

const DEFAULT_MAX_STEP = 12;

function clamp(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(100, Math.round(num)));
}

export function createProgressSmoother(maxStep = DEFAULT_MAX_STEP) {
  let shown = 0;
  return {
    get value() {
      return shown;
    },
    // Точное значение без сглаживания: старт новой задачи и восстановление
    // после перезагрузки, когда известный прогресс уже есть.
    set(value) {
      shown = clamp(value);
      return shown;
    },
    // Следующий показанный процент: не ниже текущего и не выше цели больше
    // чем на maxStep. Откат цели вниз (100 → 96 на стадии saving) гасится.
    step(target) {
      const next = clamp(target);
      if (next > shown) shown = Math.min(next, shown + maxStep);
      return shown;
    },
  };
}