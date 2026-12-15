// Кейсы фазы 6: видео без звука, моно, 48 кГц, очень короткое видео
// (docs/media/mp3.md, тест-матрица). Декодирование в браузере проверяется
// живым прогоном; здесь — чистая логика: дублирование моно, ресемплинг,
// границы и отмена.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  encodeMp3,
  floatTo16,
  getStereoChannels,
  resampleChannel,
  runMp3,
} from '../src/background/mp3.js';
import { ERROR_CODES } from '../src/shared/errors.js';

/** Псевдо-AudioBuffer: только то, что читает mp3.js. */
function fakeBuffer({ channels = 2, sampleRate = 44100, seconds = 1 } = {}) {
  const length = Math.max(1, Math.round(sampleRate * seconds));
  const data = [];
  for (let channel = 0; channel < channels; channel += 1) {
    const samples = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      samples[i] = channel === 0 ? 0.4 * Math.sin((2 * Math.PI * 440 * i) / sampleRate) : -0.2;
    }
    data.push(samples);
  }
  return {
    numberOfChannels: channels,
    sampleRate,
    length,
    duration: length / sampleRate,
    getChannelData: (index) => data[index],
  };
}

function totalBytes(chunks) {
  return chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
}

function assertMp3Frames(chunks) {
  assert.ok(chunks.length > 0, 'ожидались кадры MP3');
  const head = chunks[0];
  // Заголовок кадра MPEG: 11 единиц синхрослов.
  assert.equal(head[0], 0xff);
  assert.equal(head[1] & 0xe0, 0xe0);
}

test('floatTo16: границы ±1 клипуются, знак сохраняется', () => {
  const out = floatTo16(new Float32Array([1, -1, 0, 2, -2, 0.5]));
  assert.equal(out[0], 0x7fff);
  assert.equal(out[1], -0x8000);
  assert.equal(out[2], 0);
  assert.equal(out[3], 0x7fff);
  assert.equal(out[4], -0x8000);
  assert.equal(out[5], 16383); // 0.5 × 0x7fff
});

test('resampleChannel: та же частота — тот же массив, иначе линейная интерполяция', () => {
  const input = new Float32Array([0, 1]);
  assert.equal(resampleChannel(input, 44100, 44100), input);
  const out = resampleChannel(input, 2, 4);
  assert.equal(out.length, 4);
  // Хвост: за последним сэмплом интерполяция «удерживает» значение (b = a).
  assert.deepEqual([...out], [0, 0.5, 1, 1]);
});

test('resampleChannel: 48 кГц → 44,1 кГц даёт ожидаемую длину', () => {
  const out = resampleChannel(new Float32Array(48000), 48000, 44100);
  assert.equal(out.length, 44100);
});

test('getStereoChannels: моно дублируется в стерео (кейс «моно»)', async () => {
  const buffer = fakeBuffer({ channels: 1, seconds: 1 });
  const { left, right } = await getStereoChannels(buffer);
  assert.equal(left.length, right.length);
  assert.deepEqual([...right.subarray(0, 16)], [...left.subarray(0, 16)]);
});

test('getStereoChannels: стерео 48 кГц ресемплируется на 44,1 кГц (кейс «48 кГц»)', async () => {
  const buffer = fakeBuffer({ channels: 2, sampleRate: 48000, seconds: 1 });
  const { left, right } = await getStereoChannels(buffer);
  assert.equal(left.length, 44100);
  assert.equal(right.length, 44100);
});

test('getStereoChannels: пустой буфер — NO_AUDIO', async () => {
  const empty = { numberOfChannels: 1, sampleRate: 44100, length: 0, getChannelData: () => new Float32Array(0) };
  await assert.rejects(() => getStereoChannels(empty), (error) => error.code === ERROR_CODES.NO_AUDIO);
  await assert.rejects(() => getStereoChannels(null), (error) => error.code === ERROR_CODES.NO_AUDIO);
});

test('encodeMp3: секунда стерео 44,1 кГц при 192 kbps — размер близок к битрейту', async () => {
  const chunks = await encodeMp3(fakeBuffer({ channels: 2, seconds: 1 }), 192);
  assertMp3Frames(chunks);
  const expected = (192 * 1000) / 8; // 24 000 Б за секунду CBR
  const actual = totalBytes(chunks);
  assert.ok(Math.abs(actual - expected) / expected < 0.1, `${actual} Б против ${expected} Б`);
});

test('encodeMp3: очень короткое видео (0,3 с) кодируется (кейс «короткое видео»)', async () => {
  const chunks = await encodeMp3(fakeBuffer({ channels: 2, seconds: 0.3 }), 192);
  assertMp3Frames(chunks);
  assert.ok(totalBytes(chunks) > 0);
});

test('encodeMp3: моно 48 кГц — дублирование и ресемплинг не роняют энкодер', async () => {
  const chunks = await encodeMp3(fakeBuffer({ channels: 1, sampleRate: 48000, seconds: 2 }), 128);
  assertMp3Frames(chunks);
  const expected = (128 * 1000 * 2) / 8;
  const actual = totalBytes(chunks);
  assert.ok(Math.abs(actual - expected) / expected < 0.1, `${actual} Б против ${expected} Б`);
});

test('encodeMp3: прогресс монотонен', async () => {
  const seen = [];
  await encodeMp3(fakeBuffer({ channels: 2, seconds: 2 }), 192, (value) => seen.push(value));
  for (let i = 1; i < seen.length; i += 1) {
    assert.ok(seen[i] >= seen[i - 1], `прогресс пошёл назад: ${seen[i - 1]} → ${seen[i]}`);
  }
});

test('encodeMp3: отмена по сигналу — CANCELLED', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => encodeMp3(fakeBuffer({ channels: 2, seconds: 1 }), 192, undefined, controller.signal),
    (error) => error.code === ERROR_CODES.CANCELLED,
  );
});

test('runMp3: без аудио-потока — NO_AUDIO, сверхлимит длительности — TOO_LONG', async () => {
  await assert.rejects(() => runMp3({}), (error) => error.code === ERROR_CODES.NO_AUDIO);
  await assert.rejects(
    () => runMp3({ audio: { url: 'https://example.test/a' }, durationSec: 7201 }),
    (error) => error.code === ERROR_CODES.TOO_LONG,
  );
});