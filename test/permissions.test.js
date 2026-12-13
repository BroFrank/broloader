import assert from 'node:assert/strict';
import test from 'node:test';

// До импорта platform.js видит globalThis: имитируем chrome с API разрешений
// (callback-стиль, как в Chrome). googlevideo поначалу не выдан.
let googlevideoGranted = false;
globalThis.chrome = {
  runtime: {
    lastError: null,
    getManifest: () => ({
      host_permissions: ['*://*.youtube.com/*', '*://*.googlevideo.com/*'],
    }),
  },
  permissions: {
    contains: (permissions, callback) => {
      const granted = permissions.origins.every(
        (pattern) => pattern !== '*://*.googlevideo.com/*' || googlevideoGranted,
      );
      callback(granted);
    },
    request: (_permissions, callback) => {
      googlevideoGranted = true;
      callback(true);
    },
  },
};

const { getHostPermissionState, manifestHostPatterns, requestHostPatterns } =
  await import('../src/shared/permissions.js');

test('manifestHostPatterns читает host_permissions из манифеста', () => {
  assert.deepEqual(manifestHostPatterns(), ['*://*.youtube.com/*', '*://*.googlevideo.com/*']);
});

test('getHostPermissionState называет недостающий паттерн', async () => {
  const state = await getHostPermissionState();
  assert.equal(state.supported, true);
  assert.equal(state.allGranted, false);
  assert.deepEqual(state.missing, ['*://*.googlevideo.com/*']);
});

test('requestHostPatterns возвращает решение пользователя и закрывает разрыв', async () => {
  assert.equal(await requestHostPatterns(), true);
  const state = await getHostPermissionState();
  assert.equal(state.allGranted, true);
  assert.deepEqual(state.missing, []);
});