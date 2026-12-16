// Кэш player и запрос к контексту страницы (AGENTS.md §8).
// Сам InnerTube-запрос делает content script: из extension-origin YouTube
// отвечает 403 "Sorry…", а same-origin запрос со страницы проходит.
import { MESSAGE, PLAYER_CACHE_PREFIX, PLAYER_CACHE_TTL_MS } from '../../../shared/constants.js';
import { BroLoaderError, ERROR_CODES } from '../../../shared/errors.js';
import { logInfo, logWarn } from '../../../shared/log.js';
import { sendToTab } from '../../../shared/messaging.js';
import { api, promisify } from '../../../shared/platform.js';
import { normalizePlayer } from './formats.js';

// Цепочка клиентов занимает до 8 с на клиента: даём странице запас.
const PAGE_REQUEST_TIMEOUT_MS = 45000;

const memoryCache = new Map();

const sessionGet = api?.storage?.session
  ? promisify((...args) => api.storage.session.get(...args))
  : null;
const sessionSet = api?.storage?.session
  ? promisify((...args) => api.storage.session.set(...args))
  : null;

async function readSessionCache(videoId) {
  if (!sessionGet) return null;
  try {
    const key = `${PLAYER_CACHE_PREFIX}${videoId}`;
    const stored = await sessionGet({ [key]: null });
    const entry = stored?.[key];
    if (!entry?.player || !Number.isFinite(entry.at)) return null;
    if (Date.now() - entry.at > PLAYER_CACHE_TTL_MS) return null;
    return entry.player;
  } catch {
    return null;
  }
}

async function writeSessionCache(videoId, player) {
  if (!sessionSet) return;
  try {
    await sessionSet({
      [`${PLAYER_CACHE_PREFIX}${videoId}`]: { at: Date.now(), player },
    });
  } catch {
    // Кэш — оптимизация, а не условие работы.
  }
}

async function requestPlayerFromTab(tabId, videoId, force = false) {
  try {
    // force доходит до страницы: без него контент-скрипт вернул бы устаревший
    // кэш player, и повторный резолв после 403 получил бы те же ссылки.
    const response = await sendToTab(
      tabId,
      MESSAGE.PLAYER_FETCH,
      { videoId, force },
      { timeoutMs: PAGE_REQUEST_TIMEOUT_MS },
    );
    if (!response?.data) {
      throw new BroLoaderError(ERROR_CODES.NO_FORMATS, 'страница не вернула player');
    }
    return response;
  } catch (error) {
    const code = error instanceof BroLoaderError ? error.code : null;
    logWarn('player', 'tab_failed', {
      videoId,
      tabId,
      code,
      message: error?.message ?? String(error),
      // Состав цепочки клиентов доезжает в error.details; события
      // content-скрипта могли уже вытесниться из кольца журнала.
      failures: error?.details?.failures ?? null,
    });
    if (error instanceof BroLoaderError && error.code !== ERROR_CODES.NO_RECEIVER) throw error;
    throw new BroLoaderError(
      ERROR_CODES.PAGE_UNAVAILABLE,
      `страница YouTube не отвечает: ${error?.message ?? error}`,
    );
  }
}

/**
 * Разрешает player по videoId. Сначала память, затем storage.session,
 * затем запрос к content script активной вкладки.
 * @param {string} videoId
 * @param {{ force?: boolean, tabId?: number|null }} [options]
 * @returns {Promise<import('./formats.js').Player>}
 */
export async function resolvePlayer(videoId, { force = false, tabId = null } = {}) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(videoId ?? ''))) {
    throw new BroLoaderError(ERROR_CODES.NO_VIDEO, 'некорректный videoId');
  }

  if (!force) {
    const cached = memoryCache.get(videoId);
    if (cached && Date.now() - cached.at <= PLAYER_CACHE_TTL_MS) {
      logInfo('player', 'cache_hit', { videoId, source: 'memory', client: cached.player.client });
      return cached.player;
    }
    const stored = await readSessionCache(videoId);
    if (stored) {
      memoryCache.set(videoId, { at: Date.now(), player: stored });
      logInfo('player', 'cache_hit', { videoId, source: 'session', client: stored.client });
      return stored;
    }
  } else {
    logInfo('player', 'cache_skip', { videoId, reason: 'force' });
  }

  if (!Number.isInteger(tabId)) {
    logWarn('player', 'no_tab', { videoId });
    throw new BroLoaderError(ERROR_CODES.PAGE_UNAVAILABLE, 'нет активной вкладки YouTube');
  }

  const response = await requestPlayerFromTab(tabId, videoId, force);
  const player = normalizePlayer(response.data, response.client ?? 'PAGE');
  if (player.formats.length === 0) {
    logWarn('player', 'empty', { videoId, tabId, client: player.client });
    throw new BroLoaderError(ERROR_CODES.NO_FORMATS, `InnerTube ${player.client}: нет ссылок`);
  }

  logInfo('player', 'resolved', {
    videoId,
    tabId,
    client: player.client,
    formats: player.formats.length,
    durationMs: player.durationMs,
    titleLength: String(player.title ?? '').length,
  });
  memoryCache.set(videoId, { at: Date.now(), player });
  await writeSessionCache(videoId, player);
  return player;
}
