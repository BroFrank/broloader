// Локали и release-фильтр diagnostics-only ключей (T4.6). Паритет наборов
// ru/en подробно проверяет test/i18n.test.js; здесь — контракт фильтра
// build.mjs: что режется в release-сборке и что фильтр не трогает.
import assert from 'node:assert/strict';
import test from 'node:test';
import ruTable from '../_locales/ru/messages.json' with { type: 'json' };
import enTable from '../_locales/en/messages.json' with { type: 'json' };
import { filterDiagnosticKeys, isDiagnosticKey } from '../build.mjs';

const ruKeys = Object.keys(ruTable);

test('паритет ru/en: одинаковый набор ключей', () => {
  assert.deepEqual(
    Object.keys(enTable).sort(),
    [...ruKeys].sort(),
    'набор ключей ru/en разошёлся',
  );
});

test('release-фильтр: режет только диагностику, остальные ключи не тронуты', () => {
  const filteredRu = filterDiagnosticKeys(ruTable);
  const filteredEn = filterDiagnosticKeys(enTable);
  const keptRu = Object.keys(filteredRu);
  const removedRu = ruKeys.filter((key) => !Object.hasOwn(filteredRu, key));

  assert.ok(removedRu.length > 0, 'фильтр ничего не отрезал');
  assert.ok(keptRu.length > 0, 'фильтр отрезал всё');

  // Паритет держится и после фильтра: он применяется к обоим локалям.
  assert.deepEqual(
    Object.keys(filteredEn).sort(),
    [...keptRu].sort(),
    'паритет ru/en после фильтра нарушен',
  );

  for (const key of removedRu) {
    assert.ok(isDiagnosticKey(key), `отрезан не-диагностический ключ: ${key}`);
  }
  // Оставшиеся записи — те же самые, байт в байт.
  for (const [key, value] of Object.entries(filteredRu)) {
    assert.ok(!isDiagnosticKey(key), `диагностика выжила: ${key}`);
    assert.deepEqual(value, ruTable[key], `запись изменена фильтром: ${key}`);
  }

  // Идемпотентность: повторный фильтр ничего не меняет.
  assert.deepEqual(filterDiagnosticKeys(filteredRu), filteredRu);
});

test('известные ключи: диагностика режется целиком, продукт выживает', () => {
  // Полный состав diagnostics-only ключей: ровно он и режется (98 → 72).
  const diagnostics = [
    'popupDiagnosticsTitle', 'popupDiagnosticsHint',
    'popupVerbose', 'popupVerboseOn', 'popupVerboseOff', 'popupVerboseFail',
    'popupProbe', 'popupProbePending', 'popupProbeNoPage', 'popupProbeOk', 'popupProbeFail',
    'popupReportBuilding', 'popupReportEmpty', 'popupReportSaved', 'popupReportFailed',
    'popupLogCopied', 'popupLogCopyFail', 'popupLogCleared', 'popupLogClearFail',
    'popupPing', 'popupPingPending', 'popupPingOk', 'popupPingFail',
    'popupDownloadReport', 'popupCopyReport', 'popupClearLogs',
  ];
  const product = [
    'extName', 'extDescription', 'actionTitle', 'stateError', 'ariaBusy',
    'popupVideoLabel', 'popupAudioLabel', 'popupChooseOption', 'popupDisclaimer',
    'popupDonate', 'popupDonateBack', 'popupUnknownVersion',
    // Граница exact-списка: popupDownload* режется только точечно,
    // по префиксу popupDownload — нет.
    'popupDownloadStarting', 'popupDownloadStarted', 'popupDownloadDone',
    // Подписи лимитов по типу файла (T10.2) — продукт, фильтр их не трогает.
    'errorTooBigVideo', 'errorTooBigAudio', 'itemTooBigVideo', 'itemTooBigAudio',
  ];

  const filtered = filterDiagnosticKeys(ruTable);
  const removed = ruKeys.filter((key) => !Object.hasOwn(filtered, key));

  assert.deepEqual(removed.sort(), [...diagnostics].sort(), 'состав отрезанных ключей разошёлся');

  for (const key of diagnostics) {
    assert.ok(key in ruTable, `ключа нет в исходной локали: ${key}`);
    assert.ok(isDiagnosticKey(key), `должен быть диагностикой: ${key}`);
    assert.ok(!Object.hasOwn(filtered, key), `не отрезан в release: ${key}`);
  }
  for (const key of product) {
    assert.ok(key in ruTable, `ключа нет в исходной локали: ${key}`);
    assert.ok(!isDiagnosticKey(key), `продукт под фильтром: ${key}`);
    assert.ok(Object.hasOwn(filtered, key), `потерян в release: ${key}`);
    assert.deepEqual(filtered[key], ruTable[key], `запись изменена: ${key}`);
  }
});