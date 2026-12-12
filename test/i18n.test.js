import assert from 'node:assert/strict';
import test from 'node:test';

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