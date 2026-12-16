// Диагностика popup: пинг фона, проверка content script, журнал и отчёт.
// В релизной сборке popup этот модуль в бандл не попадает: в HTML лежит
// пустой #diagnostics-slot, и заполняет его только dev-entry (разделение
// entry — фаза 4). Разметка строится через createElement/textContent —
// Trusted Types на youtube.com не разрешает innerHTML, а правило действует
// и в popup.
import { MESSAGE } from '../shared/constants.js';
import { errorMessageKey } from '../shared/errors.js';
import { getMessage } from '../shared/i18n.js';
import { LOG_KEYS, LOG_MESSAGE } from '../diagnostics/constants.js';
import { collectLogEnvironment } from '../diagnostics/env.js';
import { buildReport } from '../diagnostics/report.js';
import { readLogSnapshot, clearLogSnapshot } from '../diagnostics/storage.js';
import { logInfo, logWarn } from '../shared/log.js';
import { sendToBackground, sendToTab } from '../shared/messaging.js';
import { api, promisify } from '../shared/platform.js';

const tabsQuery = api.tabs ? promisify((...args) => api.tabs.query(...args)) : null;
const localGet = api.storage?.local
  ? promisify((...args) => api.storage.local.get(...args))
  : null;
const localSet = api.storage?.local
  ? promisify((...args) => api.storage.local.set(...args))
  : null;

// Все строки интерфейса — из _locales, в коде только ключи.
function translate(key, substitutions) {
  return getMessage(key, substitutions) || key;
}

function localizedError(error) {
  const key = errorMessageKey(error?.code);
  return getMessage(key) || error?.message || error?.code || translate('errorUnknown');
}

function el(tag, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

// Узел с ключом перевода: data-i18n позволяет applyStaticI18n перерисовать
// текст при смене языка, текст ставим сразу, чтобы не мигало.
function i18nText(node, key) {
  node.dataset.i18n = key;
  node.textContent = translate(key);
  return node;
}

function i18nButton(id, key) {
  const node = el('button', 'popup__button');
  node.type = 'button';
  node.id = id;
  return i18nText(node, key);
}

function liveRegion(node) {
  node.setAttribute('role', 'status');
  node.setAttribute('aria-live', 'polite');
  return node;
}

/**
 * Заполняет контейнер секцией диагностики и вешает обработчики.
 * @param {HTMLElement|null} container
 * @param {{ detectSite?: (url: string) => { site: unknown, mediaId: string|null } }} [options]
 *   detectSite (из popup.js) определяет медиа-идентификатор страницы через
 *   реестр сайтов, чтобы diagnostics не знал конкретного сайта.
 * @returns {HTMLElement|null} смонтированная секция
 */
export function mountDiagnostics(container, options = {}) {
  const { detectSite = () => ({ site: null, mediaId: null }) } = options;
  if (!container) return null;

  const section = el('section', 'popup__diagnostics');

  section.appendChild(i18nText(el('h2', 'popup__section-title'), 'popupDiagnosticsTitle'));
  section.appendChild(i18nText(el('p', 'popup__hint popup__hint--small'), 'popupDiagnosticsHint'));

  // Флаг подробного журнала: debug-события в кольце.
  const toggle = el('label', 'popup__toggle');
  const verboseToggle = el('input');
  verboseToggle.type = 'checkbox';
  verboseToggle.id = 'verbose';
  toggle.appendChild(verboseToggle);
  toggle.appendChild(i18nText(el('span'), 'popupVerbose'));
  section.appendChild(toggle);

  const actions = el('div', 'popup__actions');
  const probeButton = i18nButton('probe', 'popupProbe');
  const reportButton = i18nButton('report', 'popupDownloadReport');
  const copyButton = i18nButton('copy', 'popupCopyReport');
  const clearButton = i18nButton('clear', 'popupClearLogs');
  actions.append(probeButton, reportButton, copyButton, clearButton);
  section.appendChild(actions);

  const diagnosticsStatus = liveRegion(el('p', 'popup__status popup__status--tight'));
  diagnosticsStatus.id = 'diagnostics-status';
  section.appendChild(diagnosticsStatus);

  // Пинг фона — тоже dev-инструмент: в release-вида popup его нет.
  const pingButton = i18nButton('ping', 'popupPing');
  section.appendChild(pingButton);
  const pingStatus = liveRegion(el('p', 'popup__status'));
  pingStatus.id = 'status';
  section.appendChild(pingStatus);

  container.appendChild(section);

  function setStatus(text, tone) {
    pingStatus.textContent = text;
    pingStatus.dataset.tone = tone;
  }

  function setDiagnosticsStatus(text, tone) {
    diagnosticsStatus.textContent = text;
    diagnosticsStatus.dataset.tone = tone;
  }

  async function checkConnection() {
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

  pingButton.addEventListener('click', () => {
    void checkConnection();
  });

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
        LOG_MESSAGE.GET_REPORT,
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

  probeButton.addEventListener('click', () => {
    probeButton.disabled = true;
    setDiagnosticsStatus(translate('popupProbePending'), 'pending');
    void (async () => {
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
    })();
  });

  reportButton.addEventListener('click', () => {
    reportButton.disabled = true;
    setDiagnosticsStatus(translate('popupReportBuilding'), 'pending');
    void (async () => {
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
    })();
  });

  copyButton.addEventListener('click', () => {
    copyButton.disabled = true;
    setDiagnosticsStatus(translate('popupReportBuilding'), 'pending');
    void (async () => {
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
    })();
  });

  clearButton.addEventListener('click', () => {
    clearButton.disabled = true;
    void (async () => {
      try {
        try {
          await sendToBackground(LOG_MESSAGE.CLEAR, {}, { timeoutMs: 3000 });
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
    })();
  });

  void (async () => {
    if (verboseToggle && localGet) {
      try {
        const stored = await localGet({ [LOG_KEYS.DEBUG]: false });
        verboseToggle.checked = stored?.[LOG_KEYS.DEBUG] === true;
      } catch {
        verboseToggle.checked = false;
      }
    }
    verboseToggle.addEventListener('change', () => {
      const enabled = verboseToggle.checked;
      void (async () => {
        try {
          await localSet?.({ [LOG_KEYS.DEBUG]: enabled });
          logInfo('popup', 'verbose', { enabled });
          setDiagnosticsStatus(translate(enabled ? 'popupVerboseOn' : 'popupVerboseOff'), 'muted');
        } catch (error) {
          logWarn('popup', 'verbose_failed', {
            enabled,
            message: error?.message ?? String(error),
          });
          setDiagnosticsStatus(translate('popupVerboseFail'), 'error');
        }
      })();
    });
  })();

  return section;
}