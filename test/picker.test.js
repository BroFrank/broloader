import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildFormatOptions,
  findOption,
  isMp3TooLong,
  isTooBig,
  pickAudioSource,
  pickLowerVideoOption,
  publicOptions,
  streamBytes,
} from '../src/sites/youtube/background/picker.js';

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

function muxedFormat(itag, height, contentLength) {
  const codec = 'avc1.4d4015';
  return {
    itag,
    kind: 'muxed',
    container: 'mp4',
    codecs: [codec, 'mp4a.40.2'],
    codec,
    mimeType: 'video/mp4; codecs="avc1.4d4015, mp4a.40.2"',
    height,
    width: Math.round((height * 16) / 9),
    fps: 30,
    bitrate: 0,
    contentLength,
    approxDurationMs: DURATION_MS,
    qualityLabel: `${height}p`,
    audioQuality: 'AUDIO_QUALITY_MEDIUM',
    url: `https://example.test/muxed/${itag}`,
    initRange: null,
    indexRange: null,
  };
}

const VIDEO_LENGTH = 100000000;
const AUDIO_LENGTH = 3747200;

function makePlayer(overrides = {}) {
  return {
    videoId: 'dcKxYScvUsU',
    title: 'HANABIE. - Spicy Queen',
    durationMs: DURATION_MS,
    client: 'ANDROID',
    resolvedAt: 0,
    formats: [
      videoFormat(137, 1080, 'avc1.640028', VIDEO_LENGTH),
      videoFormat(136, 720, 'av01.0.05M.08', 50000000),
      videoFormat(135, 480, 'avc1.4d401f', 30000000),
      videoFormat(133, 240, 'avc1.4d4015', 6000000),
      muxedFormat(18, 360, 20000000),
      audioFormat(140, 'mp4', 'mp4a.40.2', 128000, AUDIO_LENGTH),
      audioFormat(251, 'webm', 'opus', 160000, 4500000),
    ],
    ...overrides,
  };
}

test('buildFormatOptions: видео 240p–1080p по убыванию, muxed выигрывает на своей высоте', () => {
  const { video } = buildFormatOptions(makePlayer());
  assert.deepEqual(video.map((option) => option.id), ['1080p', '720p', '480p', '360p', '240p']);
  assert.equal(video.find((option) => option.id === '360p').muxed, true);
  assert.equal(video.find((option) => option.id === '1080p').muxed, false);
});

test('buildFormatOptions: размер видео = видео + аудио, muxed — только свой поток', () => {
  const { video } = buildFormatOptions(makePlayer());
  const full = video.find((option) => option.id === '1080p');
  const muxed = video.find((option) => option.id === '360p');
  assert.equal(full.sizeBytes, VIDEO_LENGTH + AUDIO_LENGTH);
  assert.equal(muxed.sizeBytes, 20000000);
});

test('buildFormatOptions: три варианта MP3, высокое качество сверху, размер по битрейту', () => {
  const { audio } = buildFormatOptions(makePlayer());
  assert.deepEqual(audio.map((option) => option.label), ['MP3 320', 'MP3 192', 'MP3 128']);
  // Размер сопоставляем по битрейту пункта, а не по индексу в списке.
  for (const option of audio) {
    assert.equal(option.sizeBytes, Math.round((option.bitrateKbps * 1000 * 234.2) / 8));
  }
  assert.equal(findOption(audio, 'mp3_192').audio.itag, 140);
});

// Порядок единый: видео — по убыванию высоты, аудио — по убыванию битрейта.
test('buildFormatOptions: аудио отсортировано по убыванию битрейта, как видео по высоте', () => {
  const { video, audio } = buildFormatOptions(makePlayer());
  const heights = video.map((option) => option.height);
  const bitrates = audio.map((option) => option.bitrateKbps);
  assert.deepEqual(heights, [...heights].sort((a, b) => b - a));
  assert.deepEqual(bitrates, [...bitrates].sort((a, b) => b - a));
});

test('buildFormatOptions: без AAC-потока остаются только muxed-варианты и резерв Opus', () => {
  const player = makePlayer();
  player.formats = player.formats.filter((format) => !(format.kind === 'audio' && format.container === 'mp4'));
  const { video, audio } = buildFormatOptions(player);
  assert.deepEqual(video.map((option) => option.id), ['360p']);
  assert.equal(audio.length, 3);
  assert.equal(audio[0].audio.itag, 251);
});

test('buildFormatOptions: без потоков звука аудио-пунктов нет', () => {
  const player = makePlayer();
  player.formats = player.formats.filter((format) => format.kind !== 'audio');
  const { video, audio } = buildFormatOptions(player);
  assert.deepEqual(video.map((option) => option.id), ['360p']);
  assert.deepEqual(audio, []);
});

test('buildFormatOptions: высоты выше 1080 и не-mp4 отбрасываются', () => {
  const player = makePlayer();
  player.formats.push(videoFormat(999, 2160, 'avc1.640033', 300000000));
  player.formats.push({
    ...videoFormat(998, 720, 'vp9', 40000000),
    container: 'webm',
    mimeType: 'video/webm; codecs="vp9"',
  });
  const { video } = buildFormatOptions(player);
  assert.deepEqual(video.map((option) => option.id), ['1080p', '720p', '480p', '360p', '240p']);
});

test('pickAudioSource: mp4a приоритетнее opus', () => {
  const player = makePlayer();
  const source = pickAudioSource(player.formats);
  assert.equal(source.itag, 140);
});

test('streamBytes: fallback на битрейт × длительность', () => {
  assert.equal(
    streamBytes({ contentLength: null, bitrate: 128000, approxDurationMs: 10000 }),
    160000,
  );
  assert.equal(streamBytes(null), 0);
});

test('publicOptions: ссылки и служебные поля не уходят в content script, флаги лимитов — уходят', () => {
  const { video } = buildFormatOptions(makePlayer());
  const publicVideo = publicOptions(video);
  assert.deepEqual(Object.keys(publicVideo[0]).sort(), ['id', 'kind', 'label', 'sizeBytes', 'tooBig', 'tooLong']);
  assert.equal(publicVideo[0].url, undefined);
});

// 4-часовое видео op5iFWp0H1k (разбор лога 10.12, пункт 6): 1080p = 4,4 ГБ —
// сверх лимита видео 2 ГиБ.
test('buildFormatOptions: сверхлимитный размер помечается tooBig, пункт не скрывается', () => {
  const player = makePlayer();
  player.formats[0] = videoFormat(137, 1080, 'avc1.640028', 4700000000);
  const { video } = buildFormatOptions(player);
  const big = findOption(video, '1080p');
  assert.equal(big.tooBig, true);
  assert.equal(big.sizeBytes, 4700000000 + AUDIO_LENGTH);
  assert.equal(video.find((option) => option.id === '720p').tooBig, false);
});

// Границы T10.1: размер пункта видео = видеопоток + аудио, поэтому граница
// 2 ГиБ задаётся contentLength видео; ровно лимит проходит, +1 байт — сверх.
test('buildFormatOptions: видео ровно 2 ГиБ проходит, плюс один байт — tooBig', () => {
  const videoGiB = 2 * 1024 * 1024 * 1024;
  const player = makePlayer();
  player.formats[0] = videoFormat(137, 1080, 'avc1.640028', videoGiB - AUDIO_LENGTH);
  const exact = findOption(buildFormatOptions(player).video, '1080p');
  assert.equal(exact.sizeBytes, videoGiB);
  assert.equal(exact.tooBig, false);

  player.formats[0] = videoFormat(137, 1080, 'avc1.640028', videoGiB - AUDIO_LENGTH + 1);
  const over = findOption(buildFormatOptions(player).video, '1080p');
  assert.equal(over.sizeBytes, videoGiB + 1);
  assert.equal(over.tooBig, true);
});

// MP3 320 на 4 часах = 610 760 000 Б — проходит лимит аудио 1 ГиБ, но
// декодирование держит весь поток в памяти: режет длительность, а не размер.
test('buildFormatOptions: длинное видео помечает MP3 tooLong даже в пределах лимита', () => {
  const player = makePlayer({ durationMs: 15269000 });
  const { audio } = buildFormatOptions(player);
  const top = findOption(audio, 'mp3_320');
  assert.equal(top.sizeBytes, 610760000);
  assert.equal(top.tooBig, false);
  assert.equal(top.tooLong, true);
  assert.equal(isMp3TooLong(15269), true);
  assert.equal(isMp3TooLong(7200), false);
  assert.equal(isMp3TooLong(7201), true);
});

// Граница T10.1: MP3 320 на 7 ч 27 мин = 1 073 760 000 Б — сверх 1 ГиБ;
// MP3 128 того же видео (429 504 000 Б) — внутри лимита.
test('buildFormatOptions: MP3 сверх 1 ГиБ помечается tooBig, меньший битрейт — нет', () => {
  const player = makePlayer({ durationMs: 26844000 });
  const { audio } = buildFormatOptions(player);
  const top = findOption(audio, 'mp3_320');
  assert.equal(top.sizeBytes, 1073760000);
  assert.equal(top.tooBig, true);
  assert.equal(top.tooLong, true);
  assert.equal(findOption(audio, 'mp3_128').tooBig, false);
});

// Очень короткое видео (кейс фазы 6): MP3-пункты остаются, размеры маленькие,
// лимиты не срабатывают.
test('buildFormatOptions: короткое видео — MP3 с малым размером и без лимитов', () => {
  const player = makePlayer({ durationMs: 8400 });
  const { audio } = buildFormatOptions(player);
  assert.equal(audio.length, 3);
  const middle = findOption(audio, 'mp3_192');
  assert.equal(middle.sizeBytes, Math.round((192 * 1000 * 8.4) / 8));
  assert.equal(middle.tooLong, false);
  assert.equal(middle.tooBig, false);
  assert.equal(middle.durationSec, 8.4);
});

test('findOption: пункт по id, чужой — null', () => {
  const { video } = buildFormatOptions(makePlayer());
  assert.equal(findOption(video, '720p')?.label, '720p');
  assert.equal(findOption(video, '1440p'), null);
});

// Границы T10.1: ровно лимит проходит, плюс один байт — сверх; лимит свой
// у каждого типа. Старый общий лимит 600 МБ ушёл: 1 ГиБ видео теперь проходит.
test('isTooBig: лимит зависит от типа — 2 ГиБ для видео, 1 ГиБ для аудио', () => {
  const GIB = 1024 * 1024 * 1024;
  assert.equal(isTooBig(2 * GIB, 'video'), false);
  assert.equal(isTooBig(2 * GIB + 1, 'video'), true);
  assert.equal(isTooBig(GIB, 'audio'), false);
  assert.equal(isTooBig(GIB + 1, 'audio'), true);
  assert.equal(isTooBig(GIB, 'video'), false);
  assert.equal(isTooBig(2 * GIB, 'audio'), true);
});

test('pickLowerVideoOption: следующий меньший пункт, ниже 240p — null', () => {
  const { video } = buildFormatOptions(makePlayer());
  const from1080 = pickLowerVideoOption(video, findOption(video, '1080p'));
  assert.equal(from1080?.id, '720p');
  const from360 = pickLowerVideoOption(video, findOption(video, '360p'));
  assert.equal(from360?.id, '240p');
  assert.equal(pickLowerVideoOption(video, findOption(video, '240p')), null);
  assert.equal(pickLowerVideoOption([], findOption(video, '1080p')), null);
  assert.equal(pickLowerVideoOption(video, null), null);
});
