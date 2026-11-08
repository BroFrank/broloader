// InnerTube: цепочка VISIONOS → IOS → ANDROID, таймаут 8 с, кэш 10 мин (AGENTS.md §8).
// VISIONOS отдаёт ссылки, которые принимают Range-запросы; ANDROID-ссылки
// в 2026 году отдают 403 на всё, кроме первого запроса, поэтому он последний.
// Без X-Goog-Visitor-Id VISIONOS отвечает LOGIN_REQUIRED, поэтому visitorData
// берётся из ytcfg на странице просмотра (без cookies, credentials: 'omit').
import { PLAYER_CACHE_PREFIX, PLAYER_CACHE_TTL_MS } from '../shared/constants.js';
import { BroLoaderError, ERROR_CODES } from '../shared/errors.js';
import { api, promisify } from '../shared/platform.js';
import { normalizePlayer } from './formats.js';

const REQUEST_TIMEOUT_MS = 8000;
const WEB_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';

const CLIENTS = [
  {
    name: 'VISIONOS',
    id: 101,
    version: '1.02',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    context: {
      clientName: 'VISIONOS',
      clientVersion: '1.02',
      deviceMake: 'Apple',
      deviceModel: 'RealityDevice17,1',
      osName: 'visionOS',
      osVersion: '26.5.23O471',
    },
  },
  {
    name: 'IOS',
    id: 5,
    version: '21.26.4',
    context: {
      clientName: 'IOS',
      clientVersion: '21.26.4',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
    },
  },
  {
    name: 'ANDROID',
    id: 3,
    version: '20.10.38',
    context: {
      clientName: 'ANDROID',
      clientVersion: '20.10.38',
      androidSdkVersion: 30,
      osName: 'Android',
      osVersion: '11',
    },
  },
];

const memoryCache = new Map();
let visitorCache = null; // { at, visitorData, apiKey }

const sessionGet = api.storage?.session
  ? promisify((...args) => api.storage.session.get(...args))
  : null;
const sessionSet = api.storage?.session
  ? promisify((...args) => api.storage.session.set(...args))
  : null;

function mapStatus(status) {
  if (status === 'LOGIN_REQUIRED' || status === 'AGE_VERIFICATION_REQUIRED') {
    return ERROR_CODES.LOGIN_REQUIRED;
  }
  return ERROR_CODES.UNPLAYABLE;
}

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

// ytcfg — обычный JSON внутри инлайн-скрипта; читаем два нужных поля
// точечными регулярками, чтобы не парсить мегабайт HTML целиком.
function parseYtcfg(html) {
  const visitor = /"VISITOR_DATA"\s*:\s*"([^"]+)"/.exec(html);
  const key = /"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/.exec(html);
  return {
    visitorData: visitor?.[1] ?? '',
    apiKey: key?.[1] ?? '',
  };
}

/**
 * Visitor data нужен VISIONOS, иначе YouTube отвечает LOGIN_REQUIRED.
 * Страница запрашивается без cookies: токен привязан к IP, а не к сессии.
 */
async function resolveVisitor() {
  if (visitorCache && Date.now() - visitorCache.at <= PLAYER_CACHE_TTL_MS) {
    return visitorCache;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch('https://www.youtube.com/', {
      credentials: 'omit',
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const html = await response.text();
    const parsed = parseYtcfg(html);
    if (!parsed.visitorData) return null;
    visitorCache = { at: Date.now(), ...parsed };
    return visitorCache;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function requestClient(videoId, client, visitor) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const key = visitor?.apiKey || WEB_KEY;
  const url = `https://www.youtube.com/youtubei/v1/player?key=${key}&prettyPrint=false`;

  const clientContext = { ...client.context };
  if (client.userAgent) clientContext.userAgent = client.userAgent;
  if (visitor?.visitorData) clientContext.visitorData = visitor.visitorData;

  const body = {
    context: { client: clientContext },
    videoId,
    contentCheckOk: true,
    racyCheckOk: true,
  };
  if (visitor?.visitorData) body.visitorData = visitor.visitorData;

  const headers = {
    'content-type': 'application/json',
    'X-YouTube-Client-Name': String(client.id),
    'X-YouTube-Client-Version': client.version,
    'X-Goog-Api-Format-Version': '2',
  };
  if (visitor?.visitorData) headers['X-Goog-Visitor-Id'] = visitor.visitorData;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      credentials: 'omit',
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new BroLoaderError(
        response.status === 403 || response.status === 410 ? ERROR_CODES.FORBIDDEN : ERROR_CODES.NETWORK,
        `InnerTube ${client.name}: HTTP ${response.status}`,
        { status: response.status },
      );
    }

    const data = await response.json();
    const status = data?.playabilityStatus?.status;
    if (status !== 'OK') {
      throw new BroLoaderError(
        mapStatus(status),
        `InnerTube ${client.name}: ${status} ${data?.playabilityStatus?.reason ?? ''}`.trim(),
      );
    }
    if (data?.videoDetails?.isLive) {
      throw new BroLoaderError(ERROR_CODES.UNPLAYABLE, 'прямой эфир не скачивается');
    }

    const player = normalizePlayer(data, client.name);
    if (player.formats.length === 0) {
      throw new BroLoaderError(ERROR_CODES.NO_FORMATS, `InnerTube ${client.name}: нет ссылок`);
    }
    return player;
  } catch (error) {
    if (error instanceof BroLoaderError) throw error;
    if (error?.name === 'AbortError') {
      throw new BroLoaderError(ERROR_CODES.TIMEOUT, `InnerTube ${client.name}: таймаут`);
    }
    throw new BroLoaderError(ERROR_CODES.NETWORK, `InnerTube ${client.name}: ${error?.message ?? error}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Разрешает player по videoId. Сначала память, затем storage.session, затем сеть.
 * @param {string} videoId
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<import('./formats.js').Player>}
 */
export async function resolvePlayer(videoId, { force = false } = {}) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(videoId ?? ''))) {
    throw new BroLoaderError(ERROR_CODES.NO_VIDEO, 'некорректный videoId');
  }

  if (!force) {
    const cached = memoryCache.get(videoId);
    if (cached && Date.now() - cached.at <= PLAYER_CACHE_TTL_MS) return cached.player;
    const stored = await readSessionCache(videoId);
    if (stored) {
      memoryCache.set(videoId, { at: Date.now(), player: stored });
      return stored;
    }
  }

  const visitor = await resolveVisitor();
  let lastError = null;
  for (const client of CLIENTS) {
    // Без visitor data VISIONOS предсказуемо получит LOGIN_REQUIRED: не тратим запрос.
    if (client.name === 'VISIONOS' && !visitor?.visitorData) continue;
    try {
      const player = await requestClient(videoId, client, visitor);
      memoryCache.set(videoId, { at: Date.now(), player });
      await writeSessionCache(videoId, player);
      return player;
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError ?? new BroLoaderError(ERROR_CODES.NETWORK, 'InnerTube недоступен');
}
