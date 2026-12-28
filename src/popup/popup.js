// Popup, release-точка входа (T4.4): описание, список сайтов, запасное
// скачивание, разрешения, донат и версия. Без диагностики: в dev-сборке
// точкой входа служит popup-dev.js, который монтирует диагностику в
// #diagnostics-slot поверх этого модуля.
import { formatDataSize } from '../shared/bytes.js';
import { MESSAGE } from '../shared/constants.js';
import { errorKeyFor } from '../shared/errors.js';
import { getMessage, getUiLanguage } from '../shared/i18n.js';
import { initLogging, logInfo, logWarn } from '../shared/log.js';
import { sendToBackground } from '../shared/messaging.js';
import { api, promisify } from '../shared/platform.js';
import { SITE_STATUS, SITES, getSiteForUrl } from '../sites/index.js';
import { mountDonateScreen } from './donate.js';

initLogging({ context: 'popup' });

// Сайт страницы и его медиа-идентификатор через реестр: popup не знает
// ничего о YouTube напрямую (videoId остаётся именем поля — временная
// совместимость сообщений до появления второго сайта). Экспортируется для
// dev-entry: диагностика получает его через options и о сайте тоже не знает.
export function detectSite(url) {
  const site = getSiteForUrl(url ?? '');
  return { site, mediaId: site?.parsePage(url ?? '') ?? null };
}

const tabsQuery = api.tabs ? promisify((...args) => api.tabs.query(...args)) : null;

// Все строки интерфейса берутся из _locales, в разметке лежат только ключи.
function translate(key, substitutions) {
  return getMessage(key, substitutions) || key;
}

function isRussian() {
  return getUiLanguage().startsWith('ru');
}

function formatSize(bytes) {
  const ru = isRussian();
  return formatDataSize(bytes, {
    locale: ru ? 'ru-RU' : 'en-US',
    units: ru ? { mib: 'МБ', gib: 'ГБ' } : { mib: 'MB', gib: 'GB' },
  });
}

function localizedError(error, kind) {
  // TOO_BIG переводится по типу файла (видео 2,5 ГБ / аудио 1,5 ГБ, T15.2).
  const key = errorKeyFor(error?.code, kind);
  // Пустой ключ (неизвестный код) — показываем текст самой ошибки.
  return getMessage(key) || error?.message || error?.code || translate('errorUnknown');
}

// Статические тексты: перерисовываются при смене языка. data-i18n есть и у
// узлов, построенных JS (список сайтов, диагностика), — они переводятся здесь же.
function applyStaticI18n() {
  for (const element of document.querySelectorAll('[data-i18n]')) {
    element.textContent = translate(element.dataset.i18n);
  }
  for (const element of document.querySelectorAll('[data-i18n-aria]')) {
    element.setAttribute('aria-label', translate(element.dataset.i18nAria));
  }
  document.documentElement.lang = isRussian() ? 'ru' : 'en';
}

applyStaticI18n();

const version = document.getElementById('version');
if (version) version.textContent = api.runtime.getManifest().version;

// --- Список поддерживаемых сайтов: единственный источник — реестр SITES ---

const siteList = document.getElementById('site-list');

const SITE_STATUS_KEYS = Object.freeze({
  [SITE_STATUS.AVAILABLE]: 'siteStatusAvailable',
  [SITE_STATUS.PLANNED]: 'siteStatusPlanned',
  [SITE_STATUS.DISABLED]: 'siteStatusDisabled',
});

function renderSites() {
  if (!siteList) return;
  siteList.replaceChildren();
  for (const site of SITES) {
    const item = document.createElement('li');
    item.className = 'popup__site';
    const name = document.createElement('span');
    name.className = 'popup__site-name';
    name.textContent = site.name;
    const status = document.createElement('span');
    status.className = 'popup__site-status';
    status.dataset.tone = site.status;
    const key = SITE_STATUS_KEYS[site.status] ?? '';
    if (key) status.dataset.i18n = key;
    status.textContent = key ? translate(key) : site.status;
    item.append(name, status);
    siteList.appendChild(item);
  }
}

renderSites();

const downloads = document.getElementById('downloads');
const videoSelect = document.getElementById('video-quality');
const audioSelect = document.getElementById('audio-quality');
const downloadStatus = document.getElementById('download-status');
const pageStatus = document.getElementById('page-status');

function setDownloadStatus(text, tone) {
  if (!downloadStatus) return;
  downloadStatus.textContent = text;
  downloadStatus.dataset.tone = tone;
}

function setPageStatus(text, tone) {
  if (!pageStatus) return;
  pageStatus.textContent = text;
  pageStatus.dataset.tone = tone;
}

// --- Скачивание из popup: путь для режима hidden, когда в шапке YouTube нет места ---

let activeTab = null;
let activeSiteId = null;
let activeVideoId = null;
const currentJobs = new Map(); // kind -> jobId
let lastVideoOptions = [];
let lastAudioOptions = [];

// Пустой пункт-приглашение нужен, чтобы повторный выбор того же качества
// снова запускал загрузку: change не срабатывает на то же самое значение.
function fillSelect(select, options, kind) {
  if (!select) return;
  select.replaceChildren();
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.disabled = true;
  placeholder.textContent = translate('popupChooseOption');
  select.appendChild(placeholder);
  for (const option of options) {
    const item = document.createElement('option');
    // Сверхлимитный пункт виден, но не выбирается: клик дал бы ошибку
    // (разбор лога 10.12, п. 6). Подпись лимита — по типу файла (T10.2).
    const blocked = Boolean(option.tooBig || option.tooLong);
    item.value = option.id;
    item.textContent = blocked
      ? `${option.label} · ${formatSize(option.sizeBytes)} · ${translate(option.tooLong ? 'itemTooLong' : (kind === 'video' ? 'itemTooBigVideo' : 'itemTooBigAudio'))}`
      : `${option.label} · ${formatSize(option.sizeBytes)}`;
    item.disabled = blocked;
    select.appendChild(item);
  }
  select.value = '';
  select.disabled = options.length === 0;
}

function resetSelect(kind) {
  const select = kind === 'video' ? videoSelect : audioSelect;
  if (!select) return;
  select.disabled = false;
  select.value = '';
}

function selectFor(kind) {
  return kind === 'video' ? videoSelect : audioSelect;
}

function applyJob(job) {
  if (!job) return;
  currentJobs.set(job.kind, job.jobId);
  const select = selectFor(job.kind);
  if (select) {
    if (job.optionId) select.value = job.optionId;
    select.disabled = true;
  }
  // Ожидающая задача (T11.3): прогресса ещё нет — статус «В очереди»,
  // селект заблокирован; переход на прогресс даст первое сообщение фона.
  if (job.state === 'queued') setDownloadStatus(translate('stateQueued'), 'pending');
  else showProgress(job.progress ?? 0);
}

function showProgress(progress) {
  const value = Math.max(0, Math.min(100, Math.round(progress)));
  setDownloadStatus(translate('popupDownloadProgress', [String(value)]), 'pending');
}

async function startFromSelect(kind, select) {
  if (!activeTab || !activeVideoId || !select?.value) return;
  const optionId = select.value;
  select.disabled = true;
  setDownloadStatus(translate('popupDownloadStarting'), 'pending');
  try {
    const data = await sendToBackground(
      MESSAGE.START_JOB,
      { videoId: activeVideoId, siteId: activeSiteId, kind, id: optionId, tabId: activeTab.id },
      { timeoutMs: 30000 },
    );
    currentJobs.set(kind, data?.jobId ?? null);
    // Слот был занят: задача встала в очередь (T11.1/T11.3). Терминал
    // активной поднимёт её, и статус переключится на прогресс.
    setDownloadStatus(
      data?.state === 'queued' ? translate('stateQueued') : translate('popupDownloadStarted'),
      'pending',
    );
  } catch (error) {
    resetSelect(kind);
    setDownloadStatus(translate('popupDownloadError', [localizedError(error, kind)]), 'error');
  }
}

videoSelect?.addEventListener('change', () => startFromSelect('video', videoSelect));
audioSelect?.addEventListener('change', () => startFromSelect('audio', audioSelect));

// Прогресс приходит и в popup: пока он открыт, состояние видно без перезагрузки.
api.runtime.onMessage.addListener((message) => {
  if (message?.type !== MESSAGE.JOB_PROGRESS) return undefined;
  const payload = message.payload;
  if (!payload || !currentJobs.has(payload.kind)) return undefined;
  if (payload.jobId && currentJobs.get(payload.kind) !== payload.jobId) return undefined;

  if (payload.state === 'done' || payload.progress >= 100) {
    currentJobs.delete(payload.kind);
    resetSelect(payload.kind);
    setDownloadStatus(translate('popupDownloadDone'), 'ok');
  } else if (payload.state === 'error') {
    currentJobs.delete(payload.kind);
    resetSelect(payload.kind);
    const reason = payload.error?.code
      ? localizedError(payload.error, payload.kind)
      : translate('errorUnknown');
    setDownloadStatus(translate('popupDownloadError', [reason]), 'error');
  } else if (payload.state === 'cancelled') {
    currentJobs.delete(payload.kind);
    resetSelect(payload.kind);
    setDownloadStatus(translate('popupDownloadCancelled'), 'muted');
  } else if (payload.state === 'queued') {
    // Ждущая задача (T11.3): без прогресс-бара, статус «В очереди».
    setDownloadStatus(translate('stateQueued'), 'pending');
  } else {
    showProgress(payload.progress ?? 0);
  }
  return undefined;
});

async function initDownloads() {
  if (!downloads || !videoSelect || !audioSelect || !tabsQuery) return;
  let tab = null;
  try {
    const tabs = await tabsQuery({ active: true, currentWindow: true });
    tab = Array.isArray(tabs) ? tabs[0] : null;
  } catch {
    tab = null;
  }

  const { site, mediaId } = detectSite(tab?.url);
  // Не наш сайт или на нём нечего качать (главная, Shorts) — секция
  // скрыта, остальной popup (запасное скачивание, донат) работает как обычно.
  if (!site || !mediaId) {
    setPageStatus(translate('popupNotWatchPage'), 'muted');
    return;
  }

  activeTab = tab;
  activeSiteId = site.id;
  activeVideoId = mediaId;
  downloads.hidden = false;
  setDownloadStatus(translate('popupLoadingFormats'), 'pending');

  try {
    const data = await sendToBackground(
      MESSAGE.GET_FORMATS,
      { videoId: mediaId, siteId: activeSiteId, tabId: tab.id },
      { timeoutMs: 60000 },
    );
    lastVideoOptions = data?.video ?? [];
    lastAudioOptions = data?.audio ?? [];
    fillSelect(videoSelect, lastVideoOptions, 'video');
    fillSelect(audioSelect, lastAudioOptions, 'audio');
    // Видео без звука: объясняем, почему селект аудио пуст (фаза 6, матрица §6).
    setDownloadStatus(
      lastVideoOptions.length && !lastAudioOptions.length ? translate('errorNoAudio') : '',
      'muted',
    );

    // Если загрузка уже идёт, показываем её прогресс после повторного открытия.
    try {
      const jobs = await sendToBackground(
        MESSAGE.GET_JOBS,
        { videoId: mediaId, siteId: activeSiteId },
      );
      for (const job of Array.isArray(jobs) ? jobs : []) applyJob(job);
    } catch {
      // Список задач — подсказка, а не условие работы.
    }
  } catch (error) {
    logWarn('popup', 'formats_failed', {
      videoId: mediaId,
      code: error?.code ?? null,
      message: error?.message ?? String(error),
    });
    setDownloadStatus(translate('popupFormatsError', [localizedError(error)]), 'error');
    videoSelect.disabled = true;
    audioSelect.disabled = true;
  }
}

void initDownloads();

// --- Host permissions: экран при отказе — объяснение и кнопка ---
// Без host-разрешений фон не вытащит googlevideo: загрузки не работают. Экран
// показывает причину и просит разрешения тем же каналом, что и контролы.

const permissionsSection = document.getElementById('permissions');
const permissionsText = document.getElementById('permissions-text');
const permissionsAllow = document.getElementById('permissions-allow');
const permissionsStatus = document.getElementById('permissions-status');

function setPermissionsStatus(text, tone) {
  if (!permissionsStatus) return;
  permissionsStatus.textContent = text;
  permissionsStatus.dataset.tone = tone;
}

function showPermissionsScreen(text) {
  if (permissionsSection) permissionsSection.hidden = false;
  if (permissionsText) permissionsText.textContent = text;
}

async function requestPermissionsFromPopup() {
  if (!permissionsAllow || permissionsAllow.disabled) return;
  permissionsAllow.disabled = true;
  setPermissionsStatus(translate('popupPermissionsRequesting'), 'pending');
  try {
    // Диалог браузера может ждать пользователя долго — таймаут щедрый.
    const result = await sendToBackground(MESSAGE.REQUEST_PERMISSIONS, {}, { timeoutMs: 120000 });
    if (result?.allGranted) {
      logInfo('popup', 'permissions_granted', {});
      if (permissionsSection) permissionsSection.hidden = true;
      return;
    }
    logWarn('popup', 'permissions_denied', { missing: result?.missing ?? null });
    setPermissionsStatus(translate('popupPermissionsDeniedAgain'), 'error');
  } catch (error) {
    logWarn('popup', 'permissions_request_failed', {
      code: error?.code ?? null,
      message: error?.message ?? String(error),
    });
    setPermissionsStatus(translate('popupPermissionsFail', [localizedError(error)]), 'error');
  } finally {
    permissionsAllow.disabled = false;
  }
}

permissionsAllow?.addEventListener('click', () => {
  void requestPermissionsFromPopup();
});

async function initPermissions() {
  if (!permissionsSection) return;
  let state = null;
  try {
    state = await sendToBackground(MESSAGE.GET_PERMISSIONS);
  } catch {
    // Фон не ответил: о сбое скажет кнопка «Проверить связь».
    return;
  }
  if (!state?.supported || state.allGranted) return;
  logWarn('popup', 'permissions_missing', { missing: state.missing ?? null });
  showPermissionsScreen(translate('popupPermissionsDenied'));
}

void initPermissions();

// --- Диагностика (dev-инструмент) ---
// #diagnostics-slot заполняет только dev-точка входа (popup-dev.js): пинг
// фона, probe, отчёты и подробный журнал. В release-сборке слот пуст.

// --- Донат-экран: второй экран popup (кошельки, копирование, QR) ---
// Скрывает основной экран целиком; «Назад»/Esc возвращают и ставят фокус
// на кнопку доната (контракт T3.3).

mountDonateScreen({
  main: document.getElementById('screen-main'),
  screen: document.getElementById('donate-screen'),
  list: document.getElementById('wallet-list'),
  status: document.getElementById('donate-status'),
  donateButton: document.getElementById('donate'),
  backButton: document.getElementById('donate-back'),
});

// --- Язык интерфейса ---
// Только язык браузера (T3.4): оверрайда из настроек больше нет,
// тексты отрисованы один раз в applyStaticI18n() при открытии popup.