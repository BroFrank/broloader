import assert from 'node:assert/strict';
import test from 'node:test';
import { formatMegabytes } from '../src/shared/bytes.js';

// Эталонные размеры из PLAN.md §2.4: подпись в списке должна совпадать с фактом.
test('formatMegabytes: крупные размеры округляются до целых', () => {
  assert.equal(formatMegabytes(123342151), '118 МБ');
  assert.equal(formatMegabytes(54228426), '52 МБ');
  assert.equal(formatMegabytes(34377556), '33 МБ');
  assert.equal(formatMegabytes(10660307), '10 МБ');
});

test('formatMegabytes: мелкие размеры — один десятичный знак', () => {
  assert.equal(formatMegabytes(3747200), '3,6 МБ');
  assert.equal(formatMegabytes(5620800), '5,4 МБ');
  assert.equal(formatMegabytes(9368000), '8,9 МБ');
});

test('formatMegabytes: локаль и единица подставляются', () => {
  assert.equal(formatMegabytes(5620800, { locale: 'en-US', unit: 'MB' }), '5.4 MB');
});

test('formatMegabytes: некорректный вход даёт пустую строку', () => {
  assert.equal(formatMegabytes(Number.NaN), '');
  assert.equal(formatMegabytes(-1), '');
});
