import { formatDataSize } from '../shared/bytes.js';
import { MESSAGE, STORAGE_KEYS } from '../shared/constants.js';
import { errorMessageKey } from '../shared/errors.js';
import { getMessage, getUiLanguage, setUiLanguage } from '../shared/i18n.js';
import { collectLogEnvironment } from '../shared/log-env.js';
import { buildReport } from '../shared/log-report.js';
import { readLogSnapshot, clearLogSnapshot } from '../shared/log-storage.js';
import { initLogging, logInfo, logWarn } from '../shared/log.js';
import { sendToBackground, sendToTab } from '../shared/messaging.js';
import { api, promisify } from '../shared/platform.js';
import {
  AUDIO_BITRATES,
  LANGUAGES,
  VIDEO_QUALITY_LABELS,
  getSettings,
  onSettingsChange,
  setSettings,
} from '../shared/settings.js';
import { getSiteForUrl } from '../sites/index.js';

initLogging({ context: 'popup' });

// Сайт страницы и его медиа-идентификатор через реестр: popup не знает
// ничего о YouTube напрямую (videoId остаётся именем поля — временная
// совместимость сообщений до появления второго сайта).
function detectSite(url) {
  const site = getSiteForUrl(url ?? '');
  return { site, mediaId: site?.parsePage(url ?? '') ?? null };
}

const tabsQuery = api.tabs ? promisify((...args) => api.tabs.query(...args)) : null;
const localGet = api.storage?.local
  ? promisify((...args) => api.storage.local.get(...args))
  : null;
const localSet = api.storage?.local
  ? promisify((...args) => api.storage.local.set(...args))
  : null;

// Все строки интерфейса берутся из _locales, в разметке лежат только ключи.
function translate(key, substitutions) {
  return getMessage(key, substitutions) || key;
}

function translateOr(key, fallback) {
  return getMessage(key) || fallback;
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

function localizedError(error) {
  const key = errorMessageKey(error?.code);
  return translateOr(key, error?.message || error?.code || translate('errorUnknown'));
}

const hint = document.getElementById('hint');

// Статические тексты: перерисовываются при смене языка в настройках.
function applyStaticI18n() {
  for (const element of document.querySelectorAll('[data-i18n]')) {
    element.textContent = translate(element.dataset.i18n);
  }
  if (hint) hint.textContent = translate('popupHint');
  document.documentElement.lang = isRussian() ? 'ru' : 'en';
}

applyStaticI18n();

const version = document.getElementById('version');
if (version) version.textContent = api.runtime.getManifest().version;

const status = document.getElementById('status');
const pingButton = document.getElementById('ping');
const downloads = document.getElementById('downloads');
const videoSelect = document.getElementById('video-quality');
const audioSelect = document.getElementById('audio-quality');
const downloadStatus = document.getElementById('download-status');
const pageStatus = document.getElementById('page-status');

function setStatus(text, tone) {
  if (!status) return;
  status.textContent = text;
  status.dataset.tone = tone;
}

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

async function checkConnection() {
  if (!pingButton) return;
  pingButton.disabled = true;
  setStatus(translate('popupPingPending'), 'pending');
  try {
    const data = await sendToBackground(MESSAGE.PING);
    setStatus(translate('popupPingOk', [data?.version ?? translate('popupUnknownVersion')]), 'ok');
  } catch (error) {
    setStatus(translate('popupPingFail', [localizedError(error)]), 'error');
  } finally {
    pingButton.disabled = false;
  }
}

pingButton?.addEventListener('click', checkConnection);

// --- Скачивание из popup: путь для режима hidden, когда в шапке YouTube нет места ---

let activeTab = null;
let activeSiteId = null;
let activeVideoId = null;
const currentJobs = new Map(); // kind -> jobId
const renderJobs = new Map(); // kind -> job, для перерисовки select при смене языка
let lastVideoOptions = [];
let lastAudioOptions = [];

// Пустой пункт-приглашение нужен, чтобы повторный выбор того же качества
// снова запускал загрузку: change не срабатывает на то же самое значение.
function fillSelect(select, options) {
  if (!select) return;
  select.replaceChildren();
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.disabled = true;
  placeholder.textContent = translate('popupChooseOption');
  select.appendChild(placeholder);
  for (const option of options) {
    const item = document.createElement('option');
    // Сверхлимитный пункт виден, но не выбирается: клик дал бы ошибку (разбор лога 10.12, п. 6).
    const blocked = Boolean(option.tooBig || option.tooLong);
    item.value = option.id;
    item.textContent = blocked
      ? `${option.label} · ${formatSize(option.sizeBytes)} · ${translate(option.tooLong ? 'itemTooLong' : 'itemTooBig')}`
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
  renderJobs.set(job.kind, job);
  const select = selectFor(job.kind);
  if (select) {
    if (job.optionId) select.value = job.optionId;
    select.disabled = true;
  }
  showProgress(job.progress ?? 0);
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
    setDownloadStatus(translate('popupDownloadStarted'), 'pending');
  } catch (error) {
    resetSelect(kind);
    setDownloadStatus(translate('popupDownloadError', [localizedError(error)]), 'error');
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
    renderJobs.delete(payload.kind);
    resetSelect(payload.kind);
    setDownloadStatus(translate('popupDownloadDone'), 'ok');
  } else if (payload.state === 'error') {
    currentJobs.delete(payload.kind);
    renderJobs.delete(payload.kind);
    resetSelect(payload.kind);
    const reason = payload.error?.code
      ? localizedError(payload.error)
      : translate('errorUnknown');
    setDownloadStatus(translate('popupDownloadError', [reason]), 'error');
  } else if (payload.state === 'cancelled') {
    currentJobs.delete(payload.kind);
    renderJobs.delete(payload.kind);
    resetSelect(payload.kind);
    setDownloadStatus(translate('popupDownloadCancelled'), 'muted');
  } else {
    showProgress(payload.progress ?? 0);
  }
  return undefined;
});

// Перерисовка select'ов загрузки при смене языка: пункты и размеры строятся
// заново, активная задача возвращается в свой select.
function rerenderDownloadSelects() {
  fillSelect(videoSelect, lastVideoOptions);
  fillSelect(audioSelect, lastAudioOptions);
  for (const [kind, job] of renderJobs) {
    const select = selectFor(kind);
    if (!select) continue;
    if (job.optionId) select.value = job.optionId;
    select.disabled = true;
  }
}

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
  // скрыта, остальной popup (пинг, диагностика) работает как обычно.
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
    fillSelect(videoSelect, lastVideoOptions);
    fillSelect(audioSelect, lastAudioOptions);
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

// --- Host permissions (PLAN.md фаза 8): экран при отказе — объяснение и кнопка ---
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

// --- Диагностика: журнал, отчёт для агента, проверка content script ---

const diagnosticsStatus = document.getElementById('diagnostics-status');
const verboseToggle = document.getElementById('verbose');
const probeButton = document.getElementById('probe');
const reportButton = document.getElementById('report');
const copyButton = document.getElementById('copy');
const clearButton = document.getElementById('clear');

function setDiagnosticsStatus(text, tone) {
  if (!diagnosticsStatus) return;
  diagnosticsStatus.textContent = text;
  diagnosticsStatus.dataset.tone = tone;
}

async function findActiveTab() {
  if (!tabsQuery) return null;
  try {
    const tabs = await tabsQuery({ active: true, currentWindow: true });
    return Array.isArray(tabs) ? tabs[0] ?? null : null;
  } catch {
    return null;
  }
}

function reportFilename() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `broloader-log-${stamp}.md`;
}

function downloadText(filename, text) {
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function buildDiagnosticsReport() {
  const tab = await findActiveTab();
  const page = tab?.url ?? null;
  const { mediaId } = detectSite(page);
  const viewport = {
    width: window.innerWidth,
    height: window.innerHeight,
    dpr: window.devicePixelRatio,
  };

  try {
    const report = await sendToBackground(
      MESSAGE.GET_LOG_REPORT,
      { page, videoId: mediaId, viewport },
      { timeoutMs: 8000 },
    );
    if (report && typeof report.markdown === 'string') return report;
  } catch (error) {
    // Фон мог не ответить: читаем storage.local напрямую тем же кольцевым API.
    logWarn('popup', 'report_bg_failed', {
      code: error?.code ?? null,
      message: error?.message ?? String(error),
    });
  }

  const snapshot = await readLogSnapshot();
  const meta = await collectLogEnvironment({ page, videoId: mediaId, viewport });
  return buildReport({ ...snapshot, meta });
}

probeButton?.addEventListener('click', async () => {
  probeButton.disabled = true;
  setDiagnosticsStatus(translate('popupProbePending'), 'pending');
  const tab = await findActiveTab();
  const { mediaId: videoId } = detectSite(tab?.url);
  if (!tab || !videoId) {
    setDiagnosticsStatus(translate('popupProbeNoPage'), 'muted');
    probeButton.disabled = false;
    return;
  }
  try {
    const data = await sendToTab(tab.id, MESSAGE.CONTENT_PING, {}, { timeoutMs: 3000 });
    logInfo('popup', 'probe', {
      videoId,
      tabId: tab.id,
      active: data?.active === true,
      marker: data?.marker === true,
    });
    setDiagnosticsStatus(
      translate('popupProbeOk', [data?.videoId ?? videoId, data?.marker ? '✓' : '—']),
      data?.active ? 'ok' : 'error',
    );
  } catch (error) {
    logWarn('popup', 'probe_failed', {
      videoId,
      tabId: tab.id,
      code: error?.code ?? null,
      message: error?.message ?? String(error),
    });
    setDiagnosticsStatus(translate('popupProbeFail', [localizedError(error)]), 'error');
  } finally {
    probeButton.disabled = false;
  }
});

reportButton?.addEventListener('click', async () => {
  reportButton.disabled = true;
  setDiagnosticsStatus(translate('popupReportBuilding'), 'pending');
  try {
    const report = await buildDiagnosticsReport();
    downloadText(reportFilename(), report.markdown);
    const count = Array.isArray(report.entries) ? report.entries.length : 0;
    const errors = Array.isArray(report.errors) ? report.errors.length : 0;
    logInfo('popup', 'report_downloaded', { entries: count, errors });
    if (count === 0) setDiagnosticsStatus(translate('popupReportEmpty'), 'muted');
    else setDiagnosticsStatus(translate('popupReportSaved', [String(count), String(errors)]), 'ok');
  } catch (error) {
    logWarn('popup', 'report_failed', {
      code: error?.code ?? null,
      message: error?.message ?? String(error),
    });
    setDiagnosticsStatus(translate('popupReportFailed', [localizedError(error)]), 'error');
  } finally {
    reportButton.disabled = false;
  }
});

copyButton?.addEventListener('click', async () => {
  copyButton.disabled = true;
  setDiagnosticsStatus(translate('popupReportBuilding'), 'pending');
  try {
    const report = await buildDiagnosticsReport();
    await navigator.clipboard.writeText(report.markdown);
    logInfo('popup', 'report_copied', {
      entries: Array.isArray(report.entries) ? report.entries.length : 0,
    });
    setDiagnosticsStatus(translate('popupLogCopied'), 'ok');
  } catch (error) {
    logWarn('popup', 'copy_failed', {
      code: error?.code ?? null,
      message: error?.message ?? String(error),
    });
    setDiagnosticsStatus(translate('popupLogCopyFail'), 'error');
  } finally {
    copyButton.disabled = false;
  }
});

clearButton?.addEventListener('click', async () => {
  clearButton.disabled = true;
  try {
    try {
      await sendToBackground(MESSAGE.CLEAR_LOGS, {}, { timeoutMs: 3000 });
    } catch {
      // Фон недоступен: чистим те же ключи напрямую.
      await clearLogSnapshot();
    }
    logInfo('popup', 'logs_cleared', {});
    setDiagnosticsStatus(translate('popupLogCleared'), 'ok');
  } catch (error) {
    logWarn('popup', 'clear_failed', {
      code: error?.code ?? null,
      message: error?.message ?? String(error),
    });
    setDiagnosticsStatus(translate('popupLogClearFail'), 'error');
  } finally {
    clearButton.disabled = false;
  }
});

async function initDiagnostics() {
  if (verboseToggle && localGet) {
    try {
      const stored = await localGet({ [STORAGE_KEYS.DEBUG]: false });
      verboseToggle.checked = stored?.[STORAGE_KEYS.DEBUG] === true;
    } catch {
      verboseToggle.checked = false;
    }
  }
  verboseToggle?.addEventListener('change', async () => {
    const enabled = verboseToggle.checked;
    try {
      await localSet?.({ [STORAGE_KEYS.DEBUG]: enabled });
      logInfo('popup', 'verbose', { enabled });
      setDiagnosticsStatus(translate(enabled ? 'popupVerboseOn' : 'popupVerboseOff'), 'muted');
    } catch (error) {
      logWarn('popup', 'verbose_failed', {
        enabled,
        message: error?.message ?? String(error),
      });
      setDiagnosticsStatus(translate('popupVerboseFail'), 'error');
    }
  });
}

void initDiagnostics();

// --- Настройки (PLAN.md фаза 7): storage.sync — переживают перезапуск браузера ---

const settingVideo = document.getElementById('setting-video');
const settingAudio = document.getElementById('setting-audio');
const settingTemplate = document.getElementById('setting-template');
const settingLanguage = document.getElementById('setting-language');
const settingsStatus = document.getElementById('settings-status');

function setSettingsStatus(text, tone) {
  if (!settingsStatus) return;
  settingsStatus.textContent = text;
  settingsStatus.dataset.tone = tone;
}

const LANGUAGE_NAMES = { ru: 'Русский', en: 'English' };

function fillSettingsOptions() {
  if (settingVideo) {
    settingVideo.replaceChildren();
    for (const label of VIDEO_QUALITY_LABELS) {
      const item = document.createElement('option');
      item.value = label;
      item.textContent = label;
      settingVideo.appendChild(item);
    }
  }
  if (settingAudio) {
    settingAudio.replaceChildren();
    for (const bitrate of AUDIO_BITRATES) {
      const item = document.createElement('option');
      item.value = `mp3_${bitrate}`;
      item.textContent = `MP3 ${bitrate}`;
      settingAudio.appendChild(item);
    }
  }
  if (settingLanguage) {
    settingLanguage.replaceChildren();
    const browser = document.createElement('option');
    browser.value = '';
    browser.textContent = translate('popupLanguageBrowser');
    settingLanguage.appendChild(browser);
    for (const language of LANGUAGES) {
      const item = document.createElement('option');
      item.value = language;
      item.textContent = LANGUAGE_NAMES[language] ?? language;
      settingLanguage.appendChild(item);
    }
  }
}

function fillSettingsControls(settings) {
  if (settingVideo) settingVideo.value = settings.defaultVideo;
  if (settingAudio) settingAudio.value = settings.defaultAudio;
  if (settingTemplate) settingTemplate.value = settings.filenameTemplate;
  if (settingLanguage) settingLanguage.value = settings.language;
}

async function saveSettings(patch) {
  const next = await setSettings(patch);
  setSettingsStatus(translate('popupSettingsSaved'), 'ok');
  return next;
}

settingVideo?.addEventListener('change', () => {
  void saveSettings({ defaultVideo: settingVideo.value });
});

settingAudio?.addEventListener('change', () => {
  void saveSettings({ defaultAudio: settingAudio.value });
});

settingTemplate?.addEventListener('change', async () => {
  const next = await saveSettings({ filenameTemplate: settingTemplate.value });
  // Нормализация могла вернуть дефолт (пусто/слишком длинно) — показываем факт.
  settingTemplate.value = next.filenameTemplate;
});

settingLanguage?.addEventListener('change', () => {
  void saveSettings({ language: settingLanguage.value });
});

// Настройки меняются и извне: запомненное качество с контролов, другая вкладка.
onSettingsChange((settings) => {
  setUiLanguage(settings.language);
  fillSettingsOptions();
  fillSettingsControls(settings);
  applyStaticI18n();
  rerenderDownloadSelects();
});

async function initSettings() {
  const settings = await getSettings();
  setUiLanguage(settings.language);
  fillSettingsOptions();
  fillSettingsControls(settings);
  applyStaticI18n();
}

void initSettings();
