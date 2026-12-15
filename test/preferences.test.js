import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PREFERENCES_KEY,
  cachedPreferences,
  loadPreferences,
  normalizePreferences,
  rememberSelection,
} from '../src/sites/youtube/preferences.js';

// В Node-тестах WebExtension API нет: loadPreferences/rememberSelection
// работают на дефолтном кэше и не должны падать (контракт platform.js).

test('normalizePreferences: пусто и мусор — дефолты', () => {
  assert.deepEqual(normalizePreferences(null), { lastVideo: '', lastAudio: '' });
  assert.deepEqual(normalizePreferences({}), { lastVideo: '', lastAudio: '' });
  assert.deepEqual(
    normalizePreferences({ lastVideo: 42, lastAudio: { id: 'mp3_128' } }),
    { lastVideo: '', lastAudio: '' },
  );
});

test('normalizePreferences: строки проходят', () => {
  assert.deepEqual(
    normalizePreferences({ lastVideo: '720p', lastAudio: 'mp3_128' }),
    { lastVideo: '720p', lastAudio: 'mp3_128' },
  );
});

test('cachedPreferences: стартует пустым', () => {
  assert.deepEqual(cachedPreferences(), { lastVideo: '', lastAudio: '' });
});

test('loadPreferences: без storage.local резолвится дефолтами', async () => {
  const prefs = await loadPreferences();
  assert.deepEqual(prefs, { lastVideo: '', lastAudio: '' });
});

test('rememberSelection: обновляет кэш по kind, чужой kind игнорирует', () => {
  rememberSelection('video', '480p');
  rememberSelection('audio', 'mp3_128');
  assert.equal(cachedPreferences().lastVideo, '480p');
  assert.equal(cachedPreferences().lastAudio, 'mp3_128');

  rememberSelection('video', '1080p');
  assert.equal(cachedPreferences().lastVideo, '1080p');
  assert.equal(cachedPreferences().lastAudio, 'mp3_128');

  rememberSelection('muxed', 'nope');
  assert.equal(cachedPreferences().lastVideo, '1080p');
});

test('PREFERENCES_KEY — строка под storage.local', () => {
  assert.equal(typeof PREFERENCES_KEY, 'string');
  assert.ok(PREFERENCES_KEY.length > 0);
});