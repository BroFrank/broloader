// Нормализация InnerTube-ответа: kind, noRange (AGENTS.md §8, план фазы 3).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeFormat, normalizePlayer, parseMime } from '../src/sites/youtube/background/formats.js';

test('parseMime: тип, контейнер и кодеки', () => {
  assert.deepEqual(parseMime('video/mp4; codecs="avc1.42001E, mp4a.40.2"'), {
    type: 'video/mp4',
    container: 'mp4',
    codecs: ['avc1.42001E', 'mp4a.40.2'],
  });
  assert.deepEqual(parseMime(''), { type: '', container: '', codecs: [] });
});

test('normalizeFormat: kind определяется mime-типом и кодеками', () => {
  const base = {
    itag: 137,
    height: 1080,
    width: 1920,
    url: 'https://example.test/v',
    approxDurationMs: 1000,
    bitrate: 4000000,
  };
  assert.equal(
    normalizeFormat({ ...base, mimeType: 'video/mp4; codecs="avc1.640028"' }).kind,
    'video',
  );
  assert.equal(
    normalizeFormat({ ...base, itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"' }).kind,
    'audio',
  );
  // itag 18: видео + звук в одном потоке.
  assert.equal(
    normalizeFormat({ ...base, itag: 18, mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"' })
      .kind,
    'muxed',
  );
});

test('normalizeFormat: noRange по умолчанию и из явного поля raw', () => {
  const raw = { itag: 18, mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', url: 'https://x/y' };
  assert.equal(normalizeFormat(raw).noRange, false);
  assert.equal(normalizeFormat(raw, 0, true).noRange, true);
  // Явное поле приоритетно: добор muxed помечает источник сам.
  assert.equal(normalizeFormat({ ...raw, noRange: false }, 0, true).noRange, false);
  assert.equal(normalizeFormat({ ...raw, noRange: true }).noRange, true);
});

function playerData(formats) {
  return {
    videoDetails: { videoId: 'dcKxYScvUsU', title: 'Тест', lengthSeconds: '10' },
    streamingData: { formats, adaptiveFormats: [] },
  };
}

test('normalizePlayer: клиент ANDROID помечает все потоки noRange', () => {
  const data = playerData([
    { itag: 18, mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', height: 360, url: 'https://x/18' },
  ]);
  const androi = normalizePlayer(data, 'ANDROID');
  assert.equal(androi.formats[0].noRange, true);
  const ios = normalizePlayer(data, 'IOS');
  assert.equal(ios.formats[0].noRange, false);
});