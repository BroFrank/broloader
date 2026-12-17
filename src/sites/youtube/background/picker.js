// Выбор потоков и расчёт размеров (AGENTS.md §9).
// Модуль чистый: на вход — нормализованный player, на выход — пункты списка.
import { MAX_AUDIO_BYTES, MAX_MP3_DURATION_SEC, MAX_VIDEO_BYTES } from '../../../shared/constants.js';
import { AUDIO_BITRATES } from '../constants.js';

export const MAX_VIDEO_HEIGHT = 1080;
export const MIN_VIDEO_HEIGHT = 240;
export { AUDIO_BITRATES };

const CODEC_SCORE = Object.freeze({ avc1: 3, av01: 2 });

function codecScore(format) {
  const codec = String(format.codec ?? '').toLowerCase();
  for (const [prefix, score] of Object.entries(CODEC_SCORE)) {
    if (codec.startsWith(prefix)) return score;
  }
  return 0;
}

/**
 * Размер потока: contentLength, иначе bitrate × duration.
 * @param {import('./formats.js').Format} format
 * @returns {number}
 */
export function streamBytes(format) {
  if (!format) return 0;
  if (Number.isFinite(format.contentLength) && format.contentLength > 0) {
    return Math.round(format.contentLength);
  }
  const bitrate = Number(format.bitrate) || 0;
  const durationMs = Number(format.approxDurationMs) || 0;
  if (bitrate > 0 && durationMs > 0) return Math.round((bitrate * durationMs) / 8000);
  return 0;
}

/**
 * Аудио-поток для MP3: AAC в MP4 (140), затем Opus в WebM (251).
 * @param {import('./formats.js').Format[]} formats
 */
export function pickAudioSource(formats) {
  const candidates = formats.filter(
    (format) => format.kind === 'audio' && format.url && format.container,
  );
  const score = (format) => {
    const codec = String(format.codec ?? '').toLowerCase();
    if (format.container === 'mp4' && codec.startsWith('mp4a')) return 3;
    if (format.container === 'webm' && codec.startsWith('opus')) return 2;
    return 1;
  };
  candidates.sort((a, b) => score(b) - score(a) || (b.bitrate || 0) - (a.bitrate || 0));
  return candidates[0] ?? null;
}

/**
 * AAC-поток, пригодный для склейки в MP4 без перекодирования.
 * @param {import('./formats.js').Format[]} formats
 */
export function pickMuxAudio(formats) {
  const candidates = formats.filter(
    (format) =>
      format.kind === 'audio' &&
      format.url &&
      format.container === 'mp4' &&
      String(format.codec ?? '').toLowerCase().startsWith('mp4a'),
  );
  candidates.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  return candidates[0] ?? null;
}

/**
 * Видео-потоки 240p–1080p, по одному на высоту, avc1 приоритетнее av01.
 * @param {import('./formats.js').Format[]} formats
 */
export function pickVideoStreams(formats) {
  const byHeight = new Map();
  for (const format of formats) {
    if (format.kind !== 'video' || !format.url) continue;
    if (format.container !== 'mp4') continue;
    if (!format.height || format.height < MIN_VIDEO_HEIGHT || format.height > MAX_VIDEO_HEIGHT) continue;
    if (codecScore(format) === 0) continue;
    const previous = byHeight.get(format.height);
    if (
      !previous ||
      codecScore(format) > codecScore(previous) ||
      (codecScore(format) === codecScore(previous) && (format.bitrate || 0) > (previous.bitrate || 0))
    ) {
      byHeight.set(format.height, format);
    }
  }
  return [...byHeight.values()].sort((a, b) => b.height - a.height);
}

/**
 * Muxed MP4 (itag 18): один файл, без склейки.
 * @param {import('./formats.js').Format[]} formats
 */
export function pickMuxed(formats) {
  const candidates = formats.filter(
    (format) =>
      format.kind === 'muxed' &&
      format.url &&
      format.container === 'mp4' &&
      format.height &&
      format.height >= MIN_VIDEO_HEIGHT &&
      format.height <= MAX_VIDEO_HEIGHT &&
      codecScore(format) > 0,
  );
  candidates.sort((a, b) => b.height - a.height || (b.bitrate || 0) - (a.bitrate || 0));
  return candidates[0] ?? null;
}

/**
 * Следующее меньшее качество: fallback, когда сетевой сбой рвёт загрузку
 * конкретного потока (разбор лога 10.12, пункт 1). Пусто, если ниже нечего.
 * @param {Array<Record<string, any>>} options пункты video-списка
 * @param {Record<string, any>} current выбранный пункт
 */
export function pickLowerVideoOption(options, current) {
  const height = Number(current?.height) || 0;
  if (height <= 0) return null;
  const lower = (Array.isArray(options) ? options : [])
    .filter((option) => option?.kind === 'video' && Number(option?.height) < height)
    .sort((a, b) => Number(b.height) - Number(a.height));
  return lower[0] ?? null;
}

/**
 * Строит пункты списка. В пункте видео лежит готовый план задачи,
 * в пункте аудио — исходный поток и битрейт MP3. Сверх лимитов
 * (видео 2 ГиБ, аудио 1 ГиБ) пункт помечается tooBig/tooLong, но не
 * скрывается (разбор лога 10.12, пункт 6).
 * @param {import('./formats.js').Player} player
 */
export function buildFormatOptions(player) {
  const formats = Array.isArray(player?.formats) ? player.formats : [];
  const durationSec =
    (Number(player?.durationMs) || Math.max(0, ...formats.map((f) => f.approxDurationMs || 0))) / 1000;

  const muxAudio = pickMuxAudio(formats);
  const muxed = pickMuxed(formats);
  const byHeight = new Map();

  for (const video of pickVideoStreams(formats)) {
    byHeight.set(video.height, { muxed: false, video, audio: muxAudio });
  }
  // Muxed-поток выигрывает на своей высоте: не нужна склейка и меньше риск.
  if (muxed) {
    byHeight.set(muxed.height, { muxed: true, video: muxed, audio: null });
  }
  // Без AAC-потока склеить MP4 нельзя: остаются только muxed-варианты.
  if (!muxAudio) {
    for (const [height, option] of byHeight) {
      if (!option.muxed) byHeight.delete(height);
    }
  }

  const video = [...byHeight.values()]
    .map(({ muxed: isMuxed, video: stream, audio }) => {
      const sizeBytes = streamBytes(stream) + (isMuxed ? 0 : streamBytes(audio));
      return {
        id: `${stream.height}p`,
        label: `${stream.height}p`,
        kind: 'video',
        height: stream.height,
        sizeBytes,
        tooBig: isTooBig(sizeBytes, 'video'),
        muxed: isMuxed,
        video: stream,
        audio: isMuxed ? null : audio,
      };
    })
    .filter((option) => option.sizeBytes > 0)
    .sort((a, b) => b.height - a.height);

  const audioSource = pickAudioSource(formats);
  const audio = audioSource
    ? AUDIO_BITRATES.map((bitrateKbps) => {
        const sizeBytes = Math.round((bitrateKbps * 1000 * durationSec) / 8);
        return {
          id: `mp3_${bitrateKbps}`,
          label: `MP3 ${bitrateKbps}`,
          kind: 'audio',
          bitrateKbps,
          sizeBytes,
          tooBig: isTooBig(sizeBytes, 'audio'),
          // Лимит MP3 — по длительности источника: декодирование держит
          // весь поток в памяти и роняет offscreen (разбор лога 10.12, пункт 6).
          tooLong: durationSec > MAX_MP3_DURATION_SEC,
          durationSec,
          audio: audioSource,
        };
      })
    : [];

  return { video, audio };
}

/**
 * Краткая сводка форматов для журнала: без URL, только itag/высоты/кодеки.
 * @param {import('./formats.js').Player} player
 */
export function describeFormats(player) {
  const formats = Array.isArray(player?.formats) ? player.formats : [];
  const byKind = { video: 0, audio: 0, muxed: 0 };
  const containers = {};
  const heights = new Set();

  for (const format of formats) {
    if (format.kind in byKind) byKind[format.kind] += 1;
    const container = format.container || 'unknown';
    containers[container] = (containers[container] ?? 0) + 1;
    if (format.height) heights.add(format.height);
  }

  const audioSource = pickAudioSource(formats);
  const muxAudio = pickMuxAudio(formats);
  const muxed = pickMuxed(formats);

  return {
    total: formats.length,
    byKind,
    containers,
    heights: [...heights].sort((a, b) => b - a),
    hasAudioSource: Boolean(audioSource),
    audioItag: audioSource?.itag ?? null,
    hasMuxAudio: Boolean(muxAudio),
    muxAudioItag: muxAudio?.itag ?? null,
    hasMuxed: Boolean(muxed),
    muxedItag: muxed?.itag ?? null,
    video: pickVideoStreams(formats).map((format) => ({
      itag: format.itag,
      height: format.height,
      codec: format.codec,
      contentLength: format.contentLength,
    })),
  };
}

/**
 * Убирает из пунктов ссылки и служебные поля: в content script они не нужны.
 * Флаги tooBig/tooLong уходят — по ним список помечает сверхлимитные пункты.
 * @param {Array<Record<string, unknown>>} options
 */
export function publicOptions(options) {
  return options.map(({ id, label, kind, sizeBytes, tooBig, tooLong }) => ({
    id,
    label,
    kind,
    sizeBytes,
    tooBig: Boolean(tooBig),
    tooLong: Boolean(tooLong),
  }));
}

/**
 * @param {Array<Record<string, any>>} options
 * @param {string} id
 */
export function findOption(options, id) {
  return options.find((option) => option.id === id) ?? null;
}

/**
 * Лимит размера по типу файла (T10.1): видео — 2 ГиБ, аудио — 1 ГиБ.
 * Ровно лимит проходит, плюс один байт — сверх.
 * @param {number} sizeBytes
 * @param {'video'|'audio'} kind
 */
export function isTooBig(sizeBytes, kind) {
  const limit = kind === 'audio' ? MAX_AUDIO_BYTES : MAX_VIDEO_BYTES;
  return Number(sizeBytes) > limit;
}

/**
 * Длительность сверх лимита MP3: декодирование целиком в памяти.
 * @param {number} durationSec
 */
export function isMp3TooLong(durationSec) {
  return Number(durationSec) > MAX_MP3_DURATION_SEC;
}
