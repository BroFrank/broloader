// Сглаживание прогресса (разбор лога 10.12, пункт 8): показанный процент движется
// монотонно и без рывка — переход стадии не должен прыгать с 1 % на 96 %.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProgressSmoother } from '../src/shared/progress.js';

test('step: подсккивает не больше чем на шаг за раз', () => {
  const smoother = createProgressSmoother(12);
  assert.equal(smoother.step(1), 1); // старт задачи: 1 % показывается сразу
  assert.equal(smoother.step(96), 13); // рывок стадии гасится
  assert.equal(smoother.step(96), 25);
  assert.equal(smoother.step(96), 37);
});

test('step: доходит до цели монотонно', () => {
  const smoother = createProgressSmoother(12);
  let shown = 0;
  for (let target = 0; target <= 96; target += 8) {
    shown = smoother.step(target);
  }
  assert.equal(shown, 96);
  // Ни одного отката назад по пути.
  assert.equal(smoother.value, 96);
});

test('step: откат цели вниз не опускает показанный процент', () => {
  const smoother = createProgressSmoother(12);
  smoother.set(50);
  // 100 → 96 на стыке saving: контрол не должен дёрнуться назад.
  assert.equal(smoother.step(96), 62);
  assert.equal(smoother.step(50), 62);
});

test('step: мусор и границы', () => {
  const smoother = createProgressSmoother(12);
  assert.equal(smoother.step(NaN), 0);
  assert.equal(smoother.step(-5), 0);
  assert.equal(smoother.step(150), 12);

  const rounder = createProgressSmoother(50);
  assert.equal(rounder.step(49.6), 50); // округление до 50
});

test('set: точное значение для восстановления задачи', () => {
  const smoother = createProgressSmoother();
  smoother.set(42.4);
  assert.equal(smoother.value, 42);
  assert.equal(smoother.step(50), 50); // цель выше — добираем шагом
  assert.equal(smoother.value, 50);
});