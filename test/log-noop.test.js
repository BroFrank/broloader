// No-op API журнала для release-сборки (T4.2; тесты — T4.6). Release
// подменяет shared/log.js и background/log-store.js на diagnostics/noop.js
// и store-noop.js через alias в build.mjs, не меняя мест вызова. Тест
// страхует контракт алиаса: наборы экспортов совпадают с реальными модулями
// (иначе release-сборка падает на бандлинге), а вызовы ничего не пишут в
// storage, не шлют сообщений и не держат слушателей.
import assert from 'node:assert/strict';
import test from 'node:test';

// Счётчики всех обращений к chrome.*: no-op обязан оставить их нетронутыми.
const counters = {
  get: 0, set: 0, remove: 0, clear: 0,
  send: 0, onChanged: 0, onMessage: 0, onSuspend: 0,
};

const area = () => ({
  get: () => { counters.get += 1; return Promise.resolve({}); },
  set: () => { counters.set += 1; return Promise.resolve(); },
  remove: () => { counters.remove += 1; return Promise.resolve(); },
  clear: () => { counters.clear += 1; return Promise.resolve(); },
});

// До импорта: shared/platform.js читает globalThis при загрузке модуля.
globalThis.chrome = {
  runtime: {
    getURL: (path) => path,
    getManifest: () => ({ version: '0.8.1' }),
    sendMessage: () => { counters.send += 1; return Promise.resolve(); },
    onMessage: { addListener: () => { counters.onMessage += 1; } },
    onSuspend: { addListener: () => { counters.onSuspend += 1; } },
  },
  storage: {
    local: area(),
    session: area(),
    onChanged: { addListener: () => { counters.onChanged += 1; } },
  },
};

const noop = await import('../src/diagnostics/noop.js');
const storeNoop = await import('../src/diagnostics/store-noop.js');
// Реальные модули — для сверки наборов экспортов. Импортируются безопасно:
// на уровне модуля chrome.* не трогают, только замыкания promisify.
const realLog = await import('../src/diagnostics/index.js');
const realStore = await import('../src/diagnostics/store.js');

const baseline = { ...counters };

test('наборы экспортов no-op совпадают с реальными модулями журнала', () => {
  // Алиас подменяет модуль «в лоб»: экспорт, появившийся в реальном API и
  // забытый в no-op, роняет release-сборку на этапе бандлинга.
  assert.deepEqual(Object.keys(noop).sort(), Object.keys(realLog).sort());
  assert.deepEqual(Object.keys(storeNoop).sort(), Object.keys(realStore).sort());
});

test('no-op журнал: все вызовы молчат — storage, сообщения и слушатели целы', async () => {
  const circular = { self: null };
  circular.self = circular;

  noop.logInfo('ui', 'inject');
  noop.logWarn('ui', 'anchor_missing', { reason: 'no_anchor' });
  noop.logError('bg', 'job.error', new Error('boom'));
  noop.logErrorFrom('bg', 'job.error', new Error('x'), { attempt: 1 });
  noop.logDebug('bg', 'chunk', { offset: 0 });
  noop.log('legacy', 'event', { a: 1 });
  noop.initLogging({ context: 'test', session: 's1' });
  noop.flushLog();

  // «Странные» аргументы — тоже не бросают.
  noop.logInfo(undefined, undefined, null);
  noop.logError('bg', 'e', undefined);
  noop.logDebug('', '', circular);

  assert.equal(noop.isDebugEnabled(), false);
  assert.equal(noop.getLogContext(), null);

  await noop.setDebug(true);
  await noop.setDebug(false);

  assert.deepEqual(counters, baseline, 'no-op дёрнул chrome.*');
});

test('no-op буфер: принимает всё, не пишет ничего, отдаёт пустой отчёт', async () => {
  const entries = [
    { t: 1, lvl: 'info', scope: 'ui', event: 'inject' },
    { t: 2, lvl: 'error', scope: 'bg', event: 'job.error' },
  ];

  assert.deepEqual(storeNoop.appendLogs(entries), { accepted: true });
  assert.deepEqual(storeNoop.appendLogs([]), { accepted: true });
  assert.deepEqual(await storeNoop.flushLogs(), { flushed: true });
  assert.deepEqual(await storeNoop.clearLogs(), { cleared: true });
  assert.deepEqual(await storeNoop.getLogReport(), { markdown: '', entries: [], errors: [] });
  assert.deepEqual(
    await storeNoop.getLogReport({ page: 'https://www.youtube.com/watch?v=x', videoId: 'x' }),
    { markdown: '', entries: [], errors: [] },
  );
  assert.deepEqual(counters, baseline, 'store-noop дёрнул chrome.*');
});