// Keep-alive фона (Firefox): константы будильника, поведение без WebExtension API
// и предикат «задача ведётся этой страницей» (shared/background).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isJobDriven, keepAliveTick } from '../src/background/jobs.js';
import {
  KEEP_ALIVE_ALARM,
  KEEP_ALIVE_PERIOD_MINUTES,
  clearKeepAlive,
  onKeepAliveTick,
  syncKeepAlive,
} from '../src/background/keep-alive.js';

test('период будильника — половина таймаута простоя по умолчанию', () => {
  const periodMs = KEEP_ALIVE_PERIOD_MINUTES * 60 * 1000;
  assert.equal(periodMs, 15000);
  // extensions.background.idle.timeout по умолчанию 30 000 мс: будильник обязан
  // сработать как минимум раз в окно простоя, с запасом на задержку диспатча.
  assert.ok(periodMs * 2 <= 30000, `период ${periodMs} мс не вдвое меньше 30 000 мс`);
  // Gecko период не клипает — дробные минуты допустимы (schema alarms.json
  // без minimum), но имя будильника стабильно: оно же ключ рассылки.
  assert.equal(KEEP_ALIVE_ALARM, 'broloader-keep-alive');
});

test('syncKeepAlive и onKeepAliveTick без API не падают', () => {
  // Node: globalThis.browser/chrome не заданы — api === null (shared/platform.js).
  syncKeepAlive(true);
  syncKeepAlive(false);
  syncKeepAlive(true);
  syncKeepAlive(undefined);
  assert.doesNotThrow(() => clearKeepAlive());
  assert.doesNotThrow(() => onKeepAliveTick(() => {}));
});

test('isJobDriven: ведётся только задача с живым контроллером', () => {
  assert.equal(isJobDriven({ state: 'resolving', controller: {} }), true);
  assert.equal(isJobDriven({ state: 'downloading', controller: {} }), true);
  assert.equal(isJobDriven({ state: 'processing', controller: {} }), true);
  assert.equal(isJobDriven({ state: 'saving', controller: {} }), true);
  // Зомби из storage.session: состояние активное, но вести его некому.
  assert.equal(isJobDriven({ state: 'downloading', controller: null }), false);
  assert.equal(isJobDriven({ state: 'done', controller: {} }), false);
  assert.equal(isJobDriven({ state: 'error', controller: {} }), false);
  assert.equal(isJobDriven({ state: 'cancelled', controller: {} }), false);
  assert.equal(isJobDriven(null), false);
  assert.equal(isJobDriven(undefined), false);
});

test('keepAliveTick: пустая очередь — без исключения', async () => {
  // Ветка зомби вызывает clearKeepAlive(); без импорта это ReferenceError,
  // который keepAliveTick пробрасывал бы наружу (index.js его глотал молча).
  await assert.doesNotReject(keepAliveTick());
});