// Регрессия кэша вкладок в broadcastToTabs (разбор лога 12.12): вкладка,
// открытая в пределах TTL, обязана попадать в рассылку — иначе потерянный
// терминальный broadcast оставлял контрол в «busy» до перезагрузки страницы.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const state = {
  queryCalls: 0,
  sentTabs: [],
  tabList: [{ id: 1 }, { id: 2 }],
  listeners: {},
  messageListeners: [],
};

// Пойманный Chrome задаётся до импорта: platform.js читает namespace при загрузке.
globalThis.chrome = {
  runtime: {
    lastError: null,
    sendMessage: () => {},
    onMessage: { addListener: (fn) => { state.messageListeners.push(fn); } },
    getURL: (path) => `chrome-extension://test/${path}`,
  },
  tabs: {
    query(_filter, cb) {
      state.queryCalls += 1;
      cb(state.tabList.map((tab) => ({ ...tab })));
    },
    sendMessage(tabId, _message, cb) {
      state.sentTabs.push(tabId);
      cb({});
    },
    onCreated: { addListener: (fn) => { state.listeners.created = fn; } },
    onRemoved: { addListener: (fn) => { state.listeners.removed = fn; } },
    onUpdated: { addListener: (fn) => { state.listeners.updated = fn; } },
  },
};

const { broadcastToTabs, onMessage } = await import('../src/shared/messaging.js');

test('broadcastToTabs: список вкладок кэшируется в пределах TTL', async () => {
  await broadcastToTabs({ type: 'JOB_PROGRESS' });
  assert.equal(state.queryCalls, 1);
  assert.deepEqual(state.sentTabs, [1, 2]);

  await broadcastToTabs({ type: 'JOB_PROGRESS' });
  assert.equal(state.queryCalls, 1);
  assert.deepEqual(state.sentTabs, [1, 2, 1, 2]);
});

test('broadcastToTabs: новая вкладка сбрасывает кэш', async () => {
  state.tabList = [{ id: 1 }, { id: 2 }, { id: 3 }];
  state.sentTabs.length = 0;
  state.listeners.created({ id: 3 });

  await broadcastToTabs({ type: 'JOB_PROGRESS' });
  assert.equal(state.queryCalls, 2);
  assert.deepEqual(state.sentTabs, [1, 2, 3]);
});

test('broadcastToTabs: навигация вкладки сбрасывает кэш', async () => {
  state.tabList = [{ id: 3 }];
  state.sentTabs.length = 0;
  state.listeners.updated(3, { url: 'https://www.youtube.com/watch?v=abc' });

  await broadcastToTabs({ type: 'JOB_PROGRESS' });
  assert.equal(state.queryCalls, 3);
  assert.deepEqual(state.sentTabs, [3]);
});

test('broadcastToTabs: смена статуса без url кэш не сбрасывает', async () => {
  state.sentTabs.length = 0;
  state.listeners.updated(3, { status: 'complete' });

  await broadcastToTabs({ type: 'JOB_PROGRESS' });
  assert.equal(state.queryCalls, 3);
  assert.deepEqual(state.sentTabs, [3]);
});

test('broadcastToTabs: закрытие вкладки сбрасывает кэш', async () => {
  state.tabList = [{ id: 4 }];
  state.sentTabs.length = 0;
  state.listeners.removed(4);

  await broadcastToTabs({ type: 'JOB_PROGRESS' });
  assert.equal(state.queryCalls, 4);
  assert.deepEqual(state.sentTabs, [4]);
});

test('onMessage: skip пропускает STAGED_* от вкладки, не отвечая за offscreen', async () => {
  const calls = [];
  onMessage(async (message) => {
    calls.push(message.type);
    return { handled: true };
  }, {
    skip: (message, sender) => message.type === 'staged_write' && Boolean(sender?.tab),
  });
  const listener = state.messageListeners.at(-1);
  const sender = { tab: { id: 7 } };

  assert.equal(listener({ type: 'staged_write' }, sender, () => {}), undefined);
  assert.deepEqual(calls, []);

  const response = await new Promise((resolve) => {
    const returned = listener({ type: 'ping' }, sender, resolve);
    assert.equal(returned, true);
  });
  assert.deepEqual(response, { ok: true, data: { handled: true } });
  assert.deepEqual(calls, ['ping']);
});
