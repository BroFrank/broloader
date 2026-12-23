// Контентный адаптер YouTube: монтирование UI сайта, ответы на сообщения
// и уборка (контракт — T2.2). Вызывается через getContentSite('youtube')
// из src/content/sites.js; проводку в content/index.js делает T2.4.
// SPA-события и наблюдатели живут внутри injector, портал — своя страховка
// на pagehide. Фоновые модули (api.js, jobs, log-store) сюда не тянуть.
import { MESSAGE } from '../../shared/constants.js';
import { fetchPlayerResponse } from './innertube.js';
import { parseVideoId } from './url.js';
import { cleanupInjector, initInjector } from './content/injector.js';
import { abortStream, nextChunk, openStream } from './content/media-streams.js';
import { cancelPipeline, installPipelinePagehide, startPipeline } from './content/pipeline.js';
import { initPortal } from './content/portal.js';

// Маркер загрузки контент-скрипта: ставит content/index.js, читает ping.
const MARKER_ATTRIBUTE = 'data-broloader';

/**
 * Монтирует блок контролов и портал списка; подписки на SPA-события
 * внутри initInjector. Идемпотентна в пределах страницы.
 */
export function initContentSite() {
  initInjector();
  initPortal();
  // pagehide/SPA-переход уносят контролы и активные пайплайны: снимаем задачи
  // и временные staged-файлы/URL до того, как контекст страницы исчезнет.
  installPipelinePagehide();
}

/**
 * Ответ на сообщение, адресованное контент-скрипту сайта.
 * PLAYER_FETCH — InnerTube-запрос из контекста страницы (AGENTS.md §8):
 * из extension-origin YouTube отвечает 403, поэтому запрос выполнила страница.
 * MEDIA_OPEN/MEDIA_CHUNK/MEDIA_ABORT — медиа-транспорт (ADR-19): вкладка
 * качает googlevideo, фон тянет чанки по одному (content/media-streams.js).
 * PIPELINE_RUN/PIPELINE_CANCEL — склейка MP4, одиночный fetch и MP3
 * выполняются здесь же, на странице (ADR-19, T14.3, content/pipeline.js).
 * CONTENT_PING — проверка живости content script (диагностика popup).
 * Неизвестный тип — null: ответ у вызывающей стороны не обязателен.
 * @param {{ type?: string, payload?: Record<string, any> }} message
 * @returns {Promise<any> | null}
 */
export function handleContentMessage(message) {
  if (message?.type === MESSAGE.PLAYER_FETCH) {
    // force пробрасывается в цепочку: повторный резолв после 403 обязан
    // обойти кэш страницы и получить свежие ссылки, а не те же устаревшие.
    return fetchPlayerResponse(message.payload?.videoId, {
      force: message.payload?.force === true,
    });
  }
  if (message?.type === MESSAGE.MEDIA_OPEN) {
    return openStream(message.payload ?? {});
  }
  if (message?.type === MESSAGE.MEDIA_CHUNK) {
    return nextChunk(message.payload ?? {});
  }
  if (message?.type === MESSAGE.MEDIA_ABORT) {
    return abortStream(message.payload ?? {});
  }
  if (message?.type === MESSAGE.PIPELINE_RUN) {
    return startPipeline(message.payload ?? {});
  }
  if (message?.type === MESSAGE.PIPELINE_CANCEL) {
    return cancelPipeline(message.payload ?? {});
  }
  if (message?.type === MESSAGE.CONTENT_PING) {
    return {
      active: true,
      page: `${location.origin}${location.pathname}`,
      videoId: parseVideoId(location.href),
      marker: document.documentElement.getAttribute(MARKER_ATTRIBUTE) === 'active',
    };
  }
  return null;
}

/**
 * Полная уборка сайта: блок, контролы, портал, polling и наблюдатели.
 * Слушатели window/документа живут до конца страницы (content script
 * страницу не переживает), поэтому снимаем только «живущее».
 */
export function cleanupContentSite() {
  cleanupInjector();
}