// Нормализация ответа InnerTube в один простой формат (AGENTS.md §8, PLAN.md фаза 3).
// Здесь нет решений «что качать» — только приведение типов. Выбор — в picker.js.

/**
 * @typedef {{
 *   itag: number,
 *   kind: 'video'|'audio'|'muxed',
 *   container: string,
 *   codecs: string[],
 *   codec: string,
 *   mimeType: string,
 *   height: number|null,
 *   width: number|null,
 *   fps: number|null,
 *   bitrate: number,
 *   contentLength: number|null,
 *   approxDurationMs: number|null,
 *   qualityLabel: string,
 *   audioQuality: string,
 *   url: string|null,
 *   initRange: { start: number, end: number }|null,
 *   indexRange: { start: number, end: number }|null,
 *   noRange: boolean,
 * }} Format
 */

/**
 * @typedef {{
 *   videoId: string,
 *   title: string,
 *   durationMs: number,
 *   client: string,
 *   formats: Format[],
 *   resolvedAt: number,
 * }} Player
 */

const AUDIO_CODEC = /^(mp4a|opus|vorbis|ac-3|ec-3|mp3)/i;

/**
 * Разбирает MIME вида `video/mp4; codecs="avc1.640028, mp4a.40.2"`.
 * @param {string} mimeType
 */
export function parseMime(mimeType) {
  const text = String(mimeType ?? '');
  const semicolon = text.indexOf(';');
  const type = (semicolon >= 0 ? text.slice(0, semicolon) : text).trim().toLowerCase();
  const container = type.includes('/') ? type.split('/')[1] : '';
  const match = /codecs\s*=\s*"?([^"]+)"?/i.exec(text);
  const codecs = match
    ? match[1].split(',').map((codec) => codec.trim()).filter(Boolean)
    : [];
  return { type, container, codecs };
}

function toNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * @param {Record<string, unknown>} raw
 * @param {number} fallbackDurationMs
 * @param {boolean} [noRangeDefault] поток качается без Range (клиент ANDROID
 *   отдаёт 403 на повторные Range-запросы, AGENTS.md §8)
 * @returns {Format}
 */
export function normalizeFormat(raw, fallbackDurationMs = 0, noRangeDefault = false) {
  const mimeType = String(raw.mimeType ?? '');
  const { type, container, codecs } = parseMime(mimeType);
  const hasAudioCodec = codecs.some((codec) => AUDIO_CODEC.test(codec));
  let kind = 'video';
  if (type.startsWith('audio/')) kind = 'audio';
  else if (hasAudioCodec) kind = 'muxed';

  const approxDurationMs = toNumber(raw.approxDurationMs) ?? fallbackDurationMs;
  const bitrate = toNumber(raw.bitrate) ?? toNumber(raw.averageBitrate) ?? 0;

  return {
    itag: Number(raw.itag),
    kind,
    container,
    codecs,
    codec: codecs[0] ?? '',
    mimeType,
    height: toNumber(raw.height),
    width: toNumber(raw.width),
    fps: toNumber(raw.fps),
    bitrate,
    contentLength: toNumber(raw.contentLength),
    approxDurationMs,
    qualityLabel: String(raw.qualityLabel ?? ''),
    audioQuality: String(raw.audioQuality ?? ''),
    url: typeof raw.url === 'string' && raw.url ? raw.url : null,
    initRange: raw.initRange ?? null,
    indexRange: raw.indexRange ?? null,
    // Явное поле raw приоритетно: добор muxed помечает источник сам.
    noRange: typeof raw.noRange === 'boolean' ? raw.noRange : noRangeDefault === true,
  };
}

/**
 * Приводит успешный ответ player к внутреннему виду.
 * @param {Record<string, any>} data
 * @param {string} client
 * @returns {Player}
 */
export function normalizePlayer(data, client) {
  const details = data?.videoDetails ?? {};
  const streaming = data?.streamingData ?? {};
  const seconds = Number(details.lengthSeconds);
  const durationMs = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0;

  const rawFormats = [
    ...(Array.isArray(streaming.formats) ? streaming.formats : []),
    ...(Array.isArray(streaming.adaptiveFormats) ? streaming.adaptiveFormats : []),
  ];

  // Ссылки клиента ANDROID живут один запрос: весь поток тянется без Range.
  const noRangeDefault = client === 'ANDROID';

  const formats = rawFormats
    .filter((raw) => raw && Number.isFinite(Number(raw.itag)))
    .map((raw) => normalizeFormat(raw, durationMs, noRangeDefault))
    .filter((format) => format.url);

  return {
    videoId: String(details.videoId ?? data?.videoId ?? ''),
    title: String(details.title ?? ''),
    durationMs: durationMs || Math.max(0, ...formats.map((format) => format.approxDurationMs ?? 0)),
    client,
    formats,
    resolvedAt: Date.now(),
  };
}
