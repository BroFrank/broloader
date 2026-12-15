import assert from 'node:assert/strict';
import test from 'node:test';
import ruTable from '../_locales/ru/messages.json' with { type: 'json' };
import enTable from '../_locales/en/messages.json' with { type: 'json' };

// До импорта platform.js видит globalThis: имитируем chrome с немецким языком,
// чтобы проверить путь «нет оверрайда — строки отдаёт браузер».
globalThis.chrome = {
  i18n: {
    getUILanguage: () => 'de-DE',
    getMessage: (key) => `native:${key}`,
  },
};

const { getMessage, getUiLanguage, setUiLanguage } = await import('../src/shared/i18n.js');

test('без оверрайда язык и строки берутся из chrome.i18n', () => {
  setUiLanguage('');
  assert.equal(getUiLanguage(), 'de');
  assert.equal(getMessage('stateError'), 'native:stateError');
});

test('оверрайд ru подставляет плейсхолдеры по порядку', () => {
  setUiLanguage('ru');
  assert.equal(getUiLanguage(), 'ru');
  assert.equal(getMessage('stateError'), 'Ошибка');
  assert.equal(getMessage('ariaBusy', ['42']), 'Загрузка 42 %, нажмите, чтобы отменить');
});

test('оверрайд en', () => {
  setUiLanguage('en');
  assert.equal(getUiLanguage(), 'en');
  assert.ok(getMessage('stateError'));
  assert.notEqual(getMessage('stateError'), 'Ошибка');
});

test('неизвестный оверрайд — откат на язык браузера', () => {
  setUiLanguage('de');
  assert.equal(getUiLanguage(), 'de');
  assert.equal(getMessage('stateError'), 'native:stateError');
});

test('неизвестный ключ в оверрайд-таблице — пустая строка', () => {
  setUiLanguage('ru');
  assert.equal(getMessage('noSuchKey'), '');
});

// Паритет локалей (T3.5): набор ключей ru/en обязан совпадать — иначе
// строка одной из локалей молча превратится в пустоту на втором языке.
test('паритет ru/en: одинаковый набор ключей, непустые строки, совпадающие плейсхолдеры', () => {
  const ruKeys = Object.keys(ruTable).sort();
  const enKeys = Object.keys(enTable).sort();
  assert.deepEqual(enKeys, ruKeys, 'набор ключей ru/en разошёлся');

  const placeholders = (entry) =>
    Object.entries(entry.placeholders ?? {})
      .map(([name, spec]) => `${name}=${spec.content}`)
      .sort();

  for (const key of ruKeys) {
    assert.ok(ruTable[key].message, `пустая строка ru: ${key}`);
    assert.ok(enTable[key].message, `пустая строка en: ${key}`);
    assert.deepEqual(
      placeholders(enTable[key]),
      placeholders(ruTable[key]),
      `плейсхолдеры разошлись: ${key}`,
    );
  }
});