// InnerTube из контекста страницы (AGENTS.md §8).
// Запросы к /youtubei/v1/player из service worker YouTube отклоняет с 403 "Sorry…":
// у расширения другой origin. Content script выполняет их same-origin и возвращает
// сырой ответ, а выбор форматов и кэш остаются в фоне.
import { PLAYER_CACHE_TTL_MS, PLAYER_FAIL_CACHE_TTL_MS } from '../../shared/constants.js';
import { BroLoaderError, ERROR_CODES } from '../../shared/errors.js';
import { logInfo, logWarn } from '../../shared/log.js';

const REQUEST_TIMEOUT_MS = 8000;

// Публичный INNERTUBE_API_KEY веб-клиента: тот же ключ YouTube отдаёт в ytcfg
// каждому посетителю, он не привязан к аккаунту и не является секретом.
// Нужен только как резерв, если страница не отдала ключ (см. resolveVisitor);
// в журнал не попадает (AGENTS.md §10.1) — пишется лишь факт его наличия.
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

let visitorCache = null; // { at, visitorData, apiKey }
const responseCache = new Map();
// Негативный кэш провала цепочки (разбор лога 10.12, пункт 7): одинаковые
// LOGIN_REQUIRED повторялись по 4 раза за 22 с, каждый раз прогоняя
// всю цепочку. Провал кэшируется на несколько минут; force его обходит.
const failCache = new Map(); // videoId -> { at, error: BroLoaderError }

// WEB-клиент отдаёт adaptiveFormats без url (SABR): для скачивания не годится.
function directFormatStats(data) {
  const streaming = data?.streamingData ?? {};
  const muxed = streaming.formats ?? [];
  const adaptive = streaming.adaptiveFormats ?? [];
  const withUrl = [...muxed, ...adaptive].filter(
    (format) => typeof format?.url === 'string' && format.url,
  );
  return {
    muxed: muxed.length,
    adaptive: adaptive.length,
    withUrl: withUrl.length,
    heights: [...new Set(withUrl.map((format) => Number(format?.height)).filter(Boolean))]
      .sort((a, b) => b - a),
  };
}

function hasDirectFormats(data) {
  return directFormatStats(data).withUrl > 0;
}

function muxedWithUrl(data) {
  return (data?.streamingData?.formats ?? []).filter(
    (format) => typeof format?.url === 'string' && format.url,
  );
}

function mapStatus(status) {
  if (status === 'LOGIN_REQUIRED' || status === 'AGE_VERIFICATION_REQUIRED') {
    return ERROR_CODES.LOGIN_REQUIRED;
  }
  return ERROR_CODES.UNPLAYABLE;
}

// ytcfg — обычный JSON внутри инлайн-скрипта; читаем два нужных поля
// точечными регулярками, чтобы не парсить мегабайт HTML целиком.
export function parseYtcfg(html) {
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
    if (!response.ok) {
      logWarn('innertube', 'visitor_failed', { status: response.status });
      return null;
    }
    const html = await response.text();
    const parsed = parseYtcfg(html);
    if (!parsed.visitorData) {
      logWarn('innertube', 'visitor_missing', { htmlBytes: html.length, hasApiKey: Boolean(parsed.apiKey) });
      return null;
    }
    visitorCache = { at: Date.now(), ...parsed };
    logInfo('innertube', 'visitor', {
      hasVisitor: true,
      hasApiKey: Boolean(parsed.apiKey),
      htmlBytes: html.length,
    });
    return visitorCache;
  } catch (error) {
    logWarn('innertube', 'visitor_error', { message: error?.message ?? String(error) });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function requestClient(videoId, client, visitor, { requireDirect = true } = {}) {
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
    // requireDirect:false нужен добору muxed: ответ годится даже без адаптивных ссылок.
    if (requireDirect && !hasDirectFormats(data)) {
      throw new BroLoaderError(ERROR_CODES.NO_FORMATS, `InnerTube ${client.name}: только SABR`);
    }
    return data;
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

// VISIONOS перестал отдавать muxed itag 18 (лог 10.12: byKind.muxed = 0 во
// всех ответах), и быстрый путь «один файл без склейки» стал недостижим.
// Если выигравший клиент не дал muxed — добираем у следующего в цепочке:
// IOS отдаёт ссылки с рабочим Range, ANDROID — только одним запросом (noRange).
async function topUpMuxed(videoId, data, primaryName, visitor) {
  if (muxedWithUrl(data).length > 0) return data;

  for (const client of CLIENTS) {
    if (client.name === primaryName) continue;
    // Без visitor data VISIONOS предсказуемо получит LOGIN_REQUIRED.
    if (client.name === 'VISIONOS' && !visitor?.visitorData) continue;

    const startedAt = Date.now();
    try {
      const extra = await requestClient(videoId, client, visitor, { requireDirect: false });
      const formats = muxedWithUrl(extra);
      if (formats.length === 0) {
        logInfo('innertube', 'topup_empty', { videoId, client: client.name });
        continue;
      }
      for (const format of formats) format.noRange = client.name === 'ANDROID';
      const streaming = (data.streamingData = data.streamingData ?? {});
      streaming.formats = [...(Array.isArray(streaming.formats) ? streaming.formats : []), ...formats];
      logInfo('innertube', 'muxed_topup', {
        videoId,
        from: client.name,
        added: formats.length,
        ms: Date.now() - startedAt,
      });
      break;
    } catch (error) {
      logWarn('innertube', 'topup_fail', {
        videoId,
        client: client.name,
        ms: Date.now() - startedAt,
        code: error?.code ?? null,
        message: error?.message ?? String(error),
      });
    }
  }
  return data;
}

/**
 * Запрашивает player из контекста страницы. Цепочка VISIONOS → IOS → ANDROID,
 * первый успешный ответ кэшируется на 10 минут; провал всей цепочки —
 * на 3 минуты (негативный кэш) и приходит агрегированной ошибкой со
 * списком клиентов и кодов в details.failures (разбор лога 10.12, пункт 7).
 * @param {string} videoId
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<{ client: string, data: Record<string, any> }>}
 */
export async function fetchPlayerResponse(videoId, { force = false } = {}) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(videoId ?? ''))) {
    throw new BroLoaderError(ERROR_CODES.NO_VIDEO, 'некорректный videoId');
  }

  if (!force) {
    const cached = responseCache.get(videoId);
    if (cached && Date.now() - cached.at <= PLAYER_CACHE_TTL_MS) return cached.result;

    const failed = failCache.get(videoId);
    if (failed) {
      if (Date.now() - failed.at <= PLAYER_FAIL_CACHE_TTL_MS) {
        logInfo('innertube', 'fail_cache_hit', {
          videoId,
          ageMs: Date.now() - failed.at,
          code: failed.error.code,
        });
        throw failed.error;
      }
      failCache.delete(videoId);
    }
  }

  const visitor = await resolveVisitor();
  const failures = [];
  let lastError = null;
  for (const client of CLIENTS) {
    // Без visitor data VISIONOS предсказуемо получит LOGIN_REQUIRED: не тратим запрос.
    if (client.name === 'VISIONOS' && !visitor?.visitorData) {
      logInfo('innertube', 'client_skip', { videoId, client: client.name, reason: 'no-visitor' });
      continue;
    }
    const startedAt = Date.now();
    try {
      const data = await requestClient(videoId, client, visitor);
      await topUpMuxed(videoId, data, client.name, visitor);
      const stats = directFormatStats(data);
      logInfo('innertube', 'client_ok', {
        videoId,
        client: client.name,
        ms: Date.now() - startedAt,
        ...stats,
      });
      const result = { client: client.name, data };
      responseCache.set(videoId, { at: Date.now(), result });
      failCache.delete(videoId);
      return result;
    } catch (error) {
      lastError = error;
      const failure = {
        client: client.name,
        code: error?.code ?? null,
        status: error?.details?.status ?? null,
        ms: Date.now() - startedAt,
        message: error?.message ?? String(error),
      };
      failures.push(failure);
      logWarn('innertube', 'client_fail', { videoId, ...failure });
    }
  }

  // Агрегированная ошибка: UI показывает текст по коду, а полный состав
  // цепочки живёт в details.failures и доезжает до журнала через error-записи.
  const summary = failures.map((failure) => `${failure.client}: ${failure.code}`).join(', ');
  const error = new BroLoaderError(
    lastError?.code ?? ERROR_CODES.NETWORK,
    failures.length > 0
      ? `InnerTube: все клиенты отказали (${summary})`
      : 'InnerTube недоступен',
    { failures, hasVisitor: Boolean(visitor?.visitorData) },
  );
  failCache.set(videoId, { at: Date.now(), error });

  logWarn('innertube', 'exhausted', {
    videoId,
    clients: CLIENTS.map((client) => client.name),
    hasVisitor: Boolean(visitor?.visitorData),
    code: error.code,
    failures: failures.map((failure) => ({
      client: failure.client,
      code: failure.code,
      status: failure.status,
    })),
  });
  throw error;
}
