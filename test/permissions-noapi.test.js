import assert from 'node:assert/strict';
import test from 'node:test';

// Отдельный файл ради изоляции globalThis: ни browser, ни chrome не заданы —
// как вне расширения. UI в этом случае не блокируем: supported=false,
// allGranted=true (shared/permissions.js).

const { getHostPermissionState, manifestHostPatterns, requestHostPatterns } =
  await import('../src/shared/permissions.js');

test('без API разрешений состояние не блокирует UI', async () => {
  assert.deepEqual(manifestHostPatterns(), []);
  const state = await getHostPermissionState();
  assert.deepEqual(state, { supported: false, allGranted: true, missing: [] });
  assert.equal(await requestHostPatterns(['*://*.youtube.com/*']), false);
});