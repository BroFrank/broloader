// Прогресс склейки: fetchStream отдаёт { received, total } одним объектом.
// Раньше mapper читал позиционные аргументы и давал NaN — прогресс был пустым.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { progressMapper } from '../src/background/mux.js';

test('progressMapper: доля пути 0–50 % маппится на прогресс задачи', () => {
  const seen = [];
  const map = progressMapper((value) => seen.push(value), 0, 50, 100);
  map({ received: 25, total: 100 });
  map({ received: 50, total: 100 });
  assert.deepEqual(seen, [12.5, 25]);
});

test('progressMapper: excess и zero total не ломают прогресс', () => {
  const seen = [];
  const map = progressMapper((value) => seen.push(value), 50, 75, 200);
  map({ received: 400, total: 200 }); // сверх ожидаемого — потолок 75
  map({ received: 100, total: 0 }); // total неизвестен — берём expectedBytes
  assert.deepEqual(seen, [75, 62.5]);
});

test('progressMapper: нулевой размер — без вызова onProgress', () => {
  const seen = [];
  const map = progressMapper((value) => seen.push(value), 0, 95, 0);
  map({ received: 10, total: 0 });
  assert.deepEqual(seen, []);
});