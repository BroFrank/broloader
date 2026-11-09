import { formatMegabytes } from '../shared/bytes.js';
import { MESSAGE } from '../shared/constants.js';
import { errorMessageKey } from '../shared/errors.js';
import { sendToBackground } from '../shared/messaging.js';
import { api, promisify } from '../shared/platform.js';
import { parseVideoId } from '../shared/url.js';

const tabsQuery = api.tabs ? promisify((...args) => api.tabs.query(...args)) : null;

// Все строки интерфейса берутся из _locales, в разметке лежат только ключи.
function translate(key, substitutions) {
  return api.i18n.getMessage(key, substitutions) || key;
}

function translateOr(key, fallback) {
  return api.i18n.getMessage(key) || fallback;
}

function isRussian() {
  return api.i18n.getUILanguage().startsWith('ru');
}

function formatSize(bytes) {
  const ru = isRussian();
  return formatMegabytes(bytes, { locale: ru ? 'ru-RU' : 'en-US', unit: ru ? 'МБ' : 'MB' });
}

function localizedError(error) {
  const key = errorMessageKey(error?.code);
  return translateOr(key, error?.message || error?.code || translate('errorUnknown'));
}

for (const element of document.querySelectorAll('[data-i18n]')) {
  element.textContent = translate(element.dataset.i18n);
}

const hint = document.getElementById('hint');
if (hint) hint.textContent = translate('popupHint');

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
let activeVideoId = null;
const currentJobs = new Map(); // kind -> jobId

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
    item.value = option.id;
    item.textContent = `${option.label} · ${formatSize(option.sizeBytes)}`;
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
      { videoId: activeVideoId, kind, id: optionId, tabId: activeTab.id },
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
    resetSelect(payload.kind);
    setDownloadStatus(translate('popupDownloadDone'), 'ok');
  } else if (payload.state === 'error') {
    currentJobs.delete(payload.kind);
    resetSelect(payload.kind);
    const reason = payload.error?.code
      ? localizedError(payload.error)
      : translate('errorUnknown');
    setDownloadStatus(translate('popupDownloadError', [reason]), 'error');
  } else if (payload.state === 'cancelled') {
    currentJobs.delete(payload.kind);
    resetSelect(payload.kind);
    setDownloadStatus(translate('popupDownloadCancelled'), 'muted');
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

  const videoId = parseVideoId(tab?.url ?? '');
  if (!videoId) {
    setPageStatus(translate('popupNotWatchPage'), 'muted');
    return;
  }

  activeTab = tab;
  activeVideoId = videoId;
  downloads.hidden = false;
  setDownloadStatus(translate('popupLoadingFormats'), 'pending');

  try {
    const data = await sendToBackground(
      MESSAGE.GET_FORMATS,
      { videoId, tabId: tab.id },
      { timeoutMs: 60000 },
    );
    fillSelect(videoSelect, data?.video ?? []);
    fillSelect(audioSelect, data?.audio ?? []);
    setDownloadStatus('', 'muted');

    // Если загрузка уже идёт, показываем её прогресс после повторного открытия.
    try {
      const jobs = await sendToBackground(MESSAGE.GET_JOBS, { videoId });
      for (const job of Array.isArray(jobs) ? jobs : []) applyJob(job);
    } catch {
      // Список задач — подсказка, а не условие работы.
    }
  } catch (error) {
    setDownloadStatus(translate('popupFormatsError', [localizedError(error)]), 'error');
    videoSelect.disabled = true;
    audioSelect.disabled = true;
  }
}

document.documentElement.lang = isRussian() ? 'ru' : 'en';
void initDownloads();
