import assert from 'node:assert/strict';
import test from 'node:test';
import { formatDataSize } from '../src/shared/bytes.js';

// Эталонные размеры из docs/sites/youtube.md: подпись в списке должна совпадать с фактом.
test('formatDataSize: крупные размеры округляются до целых', () => {
  assert.equal(formatDataSize(123342151), '118 МБ');
  assert.equal(formatDataSize(54228426), '52 МБ');
  assert.equal(formatDataSize(34377556), '33 МБ');
  assert.equal(formatDataSize(10660307), '10 МБ');
});

test('formatDataSize: мелкие размеры — один десятичный знак', () => {
  assert.equal(formatDataSize(3747200), '3,6 МБ');
  assert.equal(formatDataSize(5620800), '5,4 МБ');
  assert.equal(formatDataSize(9368000), '8,9 МБ');
});

// 4-часовое видео (разбор лога 10.12, пункт 6): 4,4 ГБ раньше печаталось как «4 500 МБ».
test('formatDataSize: от одного гибайта — ГБ, а не тысячи МБ', () => {
  assert.equal(formatDataSize(4724464025), '4,4 ГБ');
  assert.equal(formatDataSize(12884901888), '12 ГБ');
  assert.equal(formatDataSize(1024 * 1024 * 1024), '1 ГБ');
  assert.equal(formatDataSize(1024 * 1024 * 1024 - 1), '1\u00A0024 МБ'); // разделители разрядов ru-RU — неразрывный пробел
});

test('formatDataSize: локаль и единицы подставляются', () => {
  assert.equal(formatDataSize(5620800, { locale: 'en-US', units: { mib: 'MB', gib: 'GB' } }), '5.4 MB');
  assert.equal(formatDataSize(4724464025, { locale: 'en-US', units: { mib: 'MB', gib: 'GB' } }), '4.4 GB');
});

test('formatDataSize: некорректный вход даёт пустую строку', () => {
  assert.equal(formatDataSize(Number.NaN), '');
  assert.equal(formatDataSize(-1), '');
});