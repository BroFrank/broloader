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

// Лимиты TOO_BIG по типу файла (T15.2): общий ключ itemTooBig/errorTooBig
// ушёл — у видео 2,5 ГБ, у аудио 1,5 ГБ, подписи раздельные.
test('лимиты по типу файла: ключи «2,5 ГБ»/«1,5 ГБ» есть в обеих локалях', async () => {
  const { errorKeyFor } = await import('../src/shared/errors.js');

  const expected = [
    ['ru', ruTable, {
      errorTooBigVideo: 'файл больше 2,5 ГБ',
      errorTooBigAudio: 'файл больше 1,5 ГБ',
      itemTooBigVideo: 'больше 2,5 ГБ',
      itemTooBigAudio: 'больше 1,5 ГБ',
    }],
    ['en', enTable, {
      errorTooBigVideo: 'file exceeds the 2.5 GB limit',
      errorTooBigAudio: 'file exceeds the 1.5 GB limit',
      itemTooBigVideo: 'over 2.5 GB',
      itemTooBigAudio: 'over 1.5 GB',
    }],
  ];
  for (const [lang, table, entries] of expected) {
    for (const [key, message] of Object.entries(entries)) {
      assert.ok(table[key], `${lang}: нет ключа ${key}`);
      assert.equal(table[key].message, message, `${lang}: текст ${key}`);
    }
    // Старых ключей с лимитом 600 МБ в локалях больше нет.
    assert.ok(!table.errorTooBig, `${lang}: остался errorTooBig`);
    assert.ok(!table.itemTooBig, `${lang}: остался itemTooBig`);
  }

  // Ключ ошибки TOO_BIG выбирается по типу файла; остальные коды — как были.
  assert.equal(errorKeyFor('TOO_BIG', 'video'), 'errorTooBigVideo');
  assert.equal(errorKeyFor('TOO_BIG', 'audio'), 'errorTooBigAudio');
  assert.equal(errorKeyFor('TOO_LONG', 'audio'), 'errorTooLong');
  assert.equal(errorKeyFor('NETWORK', 'video'), 'errorNetwork');
});