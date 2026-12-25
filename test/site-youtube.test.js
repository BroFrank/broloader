// Контракт адаптеров YouTube (T2.2): фоновый и контентный.
// Фоновые проверки — чистые функции и форма экспорта; контентному адаптеру
// нужны заглушки location/document (node --test запускает каждый файл
// в своём процессе, глобалы здесь не мешают другим тестам).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { MESSAGE } from '../src/shared/constants.js';
import * as contentSite from '../src/sites/youtube/content.js';
import * as youtubeAdapter from '../src/sites/youtube/background.js';
import { getContentSite } from '../src/content/sites.js';
import { getBackgroundSite } from '../src/background/sites.js';

const DURATION_MS = 234200;

function videoFormat(itag, height, codec, contentLength) {
  return {
    itag,
    kind: 'video',
    container: 'mp4',
    codecs: [codec],
    codec,
    mimeType: `video/mp4; codecs="${codec}"`,
    height,
    width: Math.round((height * 16) / 9),
    fps: 30,
    bitrate: 0,
    contentLength,
    approxDurationMs: DURATION_MS,
    qualityLabel: `${height}p`,
    audioQuality: '',
    url: `https://example.test/video/${itag}`,
    initRange: null,
    indexRange: null,
  };
}

function audioFormat(itag, container, codec, bitrate, contentLength) {
  return {
    itag,
    kind: 'audio',
    container,
    codecs: [codec],
    codec,
    mimeType: `${container === 'webm' ? 'audio/webm' : 'audio/mp4'}; codecs="${codec}"`,
    height: null,
    width: null,
    fps: null,
    bitrate,
    contentLength,
    approxDurationMs: DURATION_MS,
    qualityLabel: '',
    audioQuality: 'AUDIO_QUALITY_MEDIUM',
    url: `https://example.test/audio/${itag}`,
    initRange: null,
    indexRange: null,
  };
}

function makePlayer() {
  return {
    videoId: 'dcKxYScvUsU',
    title: 'HANABIE. - Spicy Queen',
    durationMs: DURATION_MS,
    client: 'ANDROID',
    resolvedAt: 0,
    formats: [
      videoFormat(137, 1080, 'avc1.640028', 100000000),
      videoFormat(136, 720, 'av01.0.05M.08', 50000000),
      videoFormat(135, 480, 'avc1.4d401f', 30000000),
      videoFormat(133, 240, 'avc1.4d4015', 6000000),
      audioFormat(140, 'mp4', 'mp4a.40.2', 128000, 3747200),
      audioFormat(251, 'webm', 'opus', 160000, 4500000),
    ],
  };
}

// --- Фоновый адаптер ---------------------------------------------------------

test('фоновый адаптер: весь контракт T2.2 экспортируется', () => {
  const required = [
    'resolvePlayer',
    'buildFormatOptions',
    'findOption',
    'isTooBig',
    'isMp3TooLong',
    'describeFormats',
    'publicOptions',
    'defaultAudioId',
    'filenameTokens',
  ];
  for (const name of required) {
    assert.equal(typeof youtubeAdapter[name], 'function', `адаптер: нет функции ${name}`);
  }
});

test('реестры отдают адаптер youtube', () => {
  assert.equal(getBackgroundSite('youtube'), youtubeAdapter);
  assert.equal(getBackgroundSite('vimeo'), null);
  const content = getContentSite('youtube');
  assert.equal(typeof content.init, 'function');
  assert.equal(typeof content.handleMessage, 'function');
  assert.equal(typeof content.cleanup, 'function');
  assert.equal(getContentSite('vimeo'), null);
});

test('defaultAudioId: mp3_192, а не первый пункт списка', () => {
  assert.equal(youtubeAdapter.defaultAudioId(), 'mp3_192');
});

test('filenameTokens: заголовок, идентификатор, качество, расширение', () => {
  assert.deepEqual(youtubeAdapter.filenameTokens({
    title: 'HANABIE. - Spicy Queen',
    videoId: 'dcKxYScvUsU',
    label: '1080p',
    kind: 'video',
  }), {
    title: 'HANABIE. - Spicy Queen',
    videoId: 'dcKxYScvUsU',
    quality: '1080p',
    ext: 'mp4',
  });
  assert.equal(
    youtubeAdapter.filenameTokens({ title: 't', videoId: 'v', label: 'MP3 320', kind: 'audio' }).ext,
    'mp3',
  );
  // Пустая задача не роняет токены: строки вместо undefined.
  assert.deepEqual(youtubeAdapter.filenameTokens(undefined), {
    title: '',
    videoId: '',
    quality: '',
    ext: 'mp4',
  });
});

test('buildFormatOptions/findOption через адаптер: пункты как у picker', () => {
  const options = youtubeAdapter.buildFormatOptions(makePlayer());
  assert.equal(options.video.length, 4);
  assert.equal(options.video[0].id, '1080p');
  assert.equal(options.audio.length, 3);

  const option = youtubeAdapter.findOption(options.video, '1080p');
  assert.ok(option);
  assert.equal(option.label, '1080p');
  // Автоматического понижения качества при сетевом сбое нет: адаптер не
  // отдаёт функции выбора меньшей высоты.
  assert.equal(youtubeAdapter.pickLowerVideoOption, undefined);
});

test('isTooBig/isMp3TooLong/describeFormats через адаптер', () => {
  const GIB = 1024 * 1024 * 1024;
  // Сигнатура T15.1: isTooBig(bytes, kind) — лимит по типу файла,
  // ровно лимит проходит, плюс один байт — сверх.
  assert.equal(youtubeAdapter.isTooBig(2.5 * GIB, 'video'), false);
  assert.equal(youtubeAdapter.isTooBig(2.5 * GIB + 1, 'video'), true);
  assert.equal(youtubeAdapter.isTooBig(1.5 * GIB, 'audio'), false);
  assert.equal(youtubeAdapter.isTooBig(1.5 * GIB + 1, 'audio'), true);
  assert.equal(youtubeAdapter.isMp3TooLong(7200), false);
  assert.equal(youtubeAdapter.isMp3TooLong(7201), true);
  assert.ok(youtubeAdapter.describeFormats(makePlayer()));
});

test('фоновый адаптер не тянет DOM-модули и контент', async () => {
  const source = await readFile(new URL('../src/sites/youtube/background.js', import.meta.url), 'utf8');
  for (const line of source.split('\n')) {
    if (!/^\s*(?:import|export)\b/.test(line)) continue;
    assert.doesNotMatch(line, /['"][^'"]*content\//, `фоновый адаптер импортирует content: ${line}`);
    assert.doesNotMatch(line, /['"][^'"]*\bwindow\b/, `фоновый адаптер: ${line}`);
  }
});

// --- Контентный адаптер ------------------------------------------------------

// Заглушки страницы: адаптер читает location/document в handleContentMessage.
globalThis.location = {
  href: 'https://www.youtube.com/watch?v=dcKxYScvUsU',
  origin: 'https://www.youtube.com',
  pathname: '/watch',
};
globalThis.document = {
  documentElement: {
    getAttribute(name) {
      return name === 'data-broloader' ? 'active' : null;
    },
  },
  getElementById() {
    return null;
  },
};

test('контентный адаптер: init/handleMessage/cleanup экспортируются', () => {
  assert.equal(typeof contentSite.initContentSite, 'function');
  assert.equal(typeof contentSite.handleContentMessage, 'function');
  assert.equal(typeof contentSite.cleanupContentSite, 'function');
});

test('CONTENT_PING через адаптер: страница, видео и маркер', () => {
  const reply = contentSite.handleContentMessage({ type: MESSAGE.CONTENT_PING });
  assert.deepEqual(reply, {
    active: true,
    page: 'https://www.youtube.com/watch',
    videoId: 'dcKxYScvUsU',
    marker: true,
  });
});

test('неизвестный тип сообщения — null', () => {
  assert.equal(contentSite.handleContentMessage({ type: 'SOMETHING_ELSE' }), null);
  assert.equal(contentSite.handleContentMessage(undefined), null);
});

test('PLAYER_FETCH через адаптер: прокидывает videoId в InnerTube', async () => {
  // Невалидный videoId — детерминированный отказ без сети: адаптер обязан
  // вернуть промис и пробросить ошибку fetchPlayerResponse, а не глотать её.
  const reply = contentSite.handleContentMessage({
    type: MESSAGE.PLAYER_FETCH,
    payload: { videoId: 'short', force: true },
  });
  assert.ok(reply instanceof Promise);
  await assert.rejects(reply, (error) => error?.code === 'NO_VIDEO');
});

test('cleanup через адаптер: без смонтированных контролов — no-op', () => {
  // mounted === null: unmountControls сводится к removePortal,getElementById → null.
  assert.doesNotThrow(() => contentSite.cleanupContentSite());
});

test('контентный адаптер не тянет фоновые модули', async () => {
  const source = await readFile(new URL('../src/sites/youtube/content.js', import.meta.url), 'utf8');
  for (const line of source.split('\n')) {
    if (!/^\s*(?:import|export)\b/.test(line)) continue;
    assert.doesNotMatch(line, /['"][^'"]*background\//, `контентный адаптер импортирует фон: ${line}`);
    assert.doesNotMatch(line, /log-store/, `контентный адаптер: ${line}`);
  }
});