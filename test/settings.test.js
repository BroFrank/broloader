import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_FILENAME_TEMPLATE } from '../src/shared/filename.js';
import {
  DEFAULT_SETTINGS,
  VIDEO_QUALITY_LABELS,
  cachedSettings,
  normalizeSettings,
  setSettings,
} from '../src/shared/settings.js';

test('normalizeSettings: пусто и мусор — дефолты', () => {
  assert.deepEqual(normalizeSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings({}), DEFAULT_SETTINGS);
  assert.deepEqual(
    normalizeSettings({ defaultVideo: '4K', defaultAudio: 'opus', filenameTemplate: '   ', language: 'de' }),
    DEFAULT_SETTINGS,
  );
});

test('normalizeSettings: валидные значения проходят', () => {
  const settings = normalizeSettings({
    defaultVideo: '480p',
    defaultAudio: 'mp3_128',
    filenameTemplate: '{title}.{ext}',
    language: 'en',
  });
  assert.equal(settings.defaultVideo, '480p');
  assert.equal(settings.defaultAudio, 'mp3_128');
  assert.equal(settings.filenameTemplate, '{title}.{ext}');
  assert.equal(settings.language, 'en');
});

test('normalizeSettings: шаблон обрезается по длине, но не пустеет', () => {
  const long = 'x'.repeat(201);
  assert.equal(normalizeSettings({ filenameTemplate: long }).filenameTemplate, DEFAULT_SETTINGS.filenameTemplate);
  assert.equal(
    normalizeSettings({ filenameTemplate: 'y'.repeat(200) }).filenameTemplate,
    'y'.repeat(200),
  );
});

test('VIDEO_QUALITY_LABELS совпадает с дефолтным выбором', () => {
  assert.ok(VIDEO_QUALITY_LABELS.includes(DEFAULT_SETTINGS.defaultVideo));
});

test('setSettings: слияние с кэшем, кэш синхронный', async () => {
  await setSettings({ defaultVideo: '720p' });
  assert.equal(cachedSettings().defaultVideo, '720p');

  await setSettings({ language: 'en' });
  assert.equal(cachedSettings().defaultVideo, '720p');
  assert.equal(cachedSettings().language, 'en');

  // Небезопасное значение откатывается, не портя кэш.
  await setSettings({ defaultAudio: 'flac' });
  assert.equal(cachedSettings().defaultAudio, 'mp3_192');
});