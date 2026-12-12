// Выбор режима с гистерезисом (разбор лога 10.12, пункт 8): без него блок колебался
// full↔compact на границе запаса — статус менял ширину на несколько пикселов,
// и каждый замер переворачивал режим (172 px full → 112 px compact → 186 px full).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RESERVE_STAY, RESERVE_UP, pickMode } from '../src/shared/mode.js';

test('первый расчёт: full при запасе >= 12 px', () => {
  assert.equal(pickMode(undefined, { full: 12, compact: 100 }), 'full');
  assert.equal(pickMode(undefined, { full: 11, compact: 100 }), 'compact');
  assert.equal(pickMode(undefined, { full: 11, compact: 5 }), 'hidden');
});

test('гистерезис: full держится при запасе 12–23 px', () => {
  // Раньше здесь был разрыв full→compact→full: свободное место плавает.
  assert.equal(pickMode('full', { full: RESERVE_STAY, compact: 100 }), 'full');
  assert.equal(pickMode('full', { full: RESERVE_UP - 1, compact: 100 }), 'full');
});

test('гистерезис: compact поднимается в full только при запасе >= 24 px', () => {
  assert.equal(pickMode('compact', { full: RESERVE_UP - 1, compact: 100 }), 'compact');
  assert.equal(pickMode('compact', { full: RESERVE_UP, compact: 100 }), 'full');
});

test('вниз: compact при запасе full < 12 px, hidden когда и compact не влезает', () => {
  assert.equal(pickMode('full', { full: 5, compact: 40 }), 'compact');
  assert.equal(pickMode('full', { full: 5, compact: 11 }), 'hidden');
  // compact держится, пока full не влез с запасом 24; если и compact тесно — hidden.
  assert.equal(pickMode('compact', { full: 20, compact: 11 }), 'hidden');
});

test('hidden выбирается заново: любое подходящее место возвращает full', () => {
  assert.equal(pickMode('hidden', { full: RESERVE_STAY, compact: 100 }), 'full');
  assert.equal(pickMode('hidden', { full: 13, compact: 60 }), 'full');
});