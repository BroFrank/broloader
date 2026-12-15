// Фоновый адаптер YouTube: всё, что фон знает про этот сайт (контракт — T2.2).
// Вызывается через getBackgroundSite('youtube') из src/background/sites.js;
// проводка в jobs.js — T2.3. DOM-модули (content/*) сюда не тянуть:
// у фона нет document, а у контентного адаптера — фоновых модулей.
import { DEFAULT_AUDIO_ID } from '../../shared/settings.js';

export { resolvePlayer } from './background/api.js';
export {
  buildFormatOptions,
  describeFormats,
  findOption,
  isMp3TooLong,
  isTooBig,
  pickLowerVideoOption,
  // jobs.js через адаптер очищает пункты перед отправкой в content script.
  publicOptions,
} from './background/picker.js';

/**
 * Качество аудио по умолчанию: mp3_192, а не первый пункт списка
 * (список идёт от высокого качества к низкому).
 */
export function defaultAudioId() {
  return DEFAULT_AUDIO_ID;
}

/**
 * Токены имени файла задачи (AGENTS.md §10): заголовок, идентификатор
 * медиа, качество, расширение. Шаблон подставляет buildFilename.
 * @param {{ title?: string, videoId?: string, label?: string, kind?: string }} job
 * @returns {{ title: string, videoId: string, quality: string, ext: 'mp3'|'mp4' }}
 */
export function filenameTokens(job) {
  return {
    title: job?.title ?? '',
    videoId: job?.videoId ?? '',
    quality: job?.label ?? '',
    ext: job?.kind === 'audio' ? 'mp3' : 'mp4',
  };
}