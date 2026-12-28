// Контролы: два combobox (video/audio) с общим порталом списка.
// Пункты приходят из фона (GET_FORMATS): UI не решает, что качать (AGENTS.md §5.9).
import { api } from '../../../shared/platform.js';
import { MESSAGE } from '../../../shared/constants.js';
import { sendToBackground } from '../../../shared/messaging.js';
import { formatDataSize } from '../../../shared/bytes.js';
import { errorKeyFor } from '../../../shared/errors.js';
import { getMessage, getUiLanguage } from '../../../shared/i18n.js';
import { logDebug, logInfo, logWarn } from '../../../shared/log.js';
import { pickMode } from '../../../shared/mode.js';
import { createProgressSmoother } from '../../../shared/progress.js';
import { DEFAULT_AUDIO_ID } from '../constants.js';
import { cachedPreferences, loadPreferences, rememberSelection } from '../preferences.js';
import { createPortal, hidePortal, positionPortal, removePortal, showPortal } from './portal.js';

// Режимы по замеру: полный, только иконка, скрыт (управление в popup).
const MODES = ['full', 'compact'];

const VIDEO_PATH = 'M3 6a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v1.5l3-1.8a.8.8 0 0 1 1.2.7v7.2a.8.8 0 0 1-1.2.7l-3-1.8V14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6Z';
const AUDIO_PATH = 'M14 2v8.5a3 3 0 1 1-2-2.8V3l-6 1v9a3 3 0 1 1 2-2.8V4Z';
const CHEVRON_PATH = 'M8 11.5L3.5 7a.75.75 0 0 1 1-1L8 9.5l3.5-3.5a.75.75 0 0 1 1 1Z';

// Высота пилюли — только по замеру кнопок строки действий (T2.7): новый
// интерфейс YouTube выше прежних 36 px, магическое число бы устарело.
// Диапазон 28–48 px страхует от мусорных замеров (скрытые шаблоны, зум).
const PILL_HEIGHT_MIN = 28;
const PILL_HEIGHT_MAX = 48;
const PILL_HEIGHT_DEFAULT = 36;

// Читает высоту первой видимой кнопки #top-level-buttons-computed и пишет
// результат в --broloader-pill-height блока (style.css подставляет её в
// height/border-radius). Вызывается из recalculateModeForBlock и после
// повторного монтажа, чтобы высота жила на SPA-переходах и при смене масштаба.
function syncPillHeight(block, anchor = null) {
  if (!block) return;
  const topButtons = (anchor ?? block.parentElement)?.querySelector?.('#top-level-buttons-computed');
  let height = PILL_HEIGHT_DEFAULT;
  if (topButtons) {
    for (const el of topButtons.querySelectorAll('button, yt-button-shape, a')) {
      const rect = el.getBoundingClientRect();
      if (rect.height > 0) {
        height = rect.height;
        break;
      }
    }
  }
  // Округление до 0,5 px: дробная высота даёт дрейф пилюли относительно строки.
  height = Math.round(height * 2) / 2;
  height = Math.min(PILL_HEIGHT_MAX, Math.max(PILL_HEIGHT_MIN, height));
  block.style.setProperty('--broloader-pill-height', `${height}px`);
}

const missingKeys = new Set();

function translate(key, substitutions) {
  const value = getMessage(key, substitutions);
  if (!value && !missingKeys.has(key)) {
    missingKeys.add(key);
    logWarn('i18n', 'missing_key', { key });
  }
  return value || key;
}

function isRussian() {
  return getUiLanguage().startsWith('ru');
}

// Один формат размера на весь интерфейс, но с локалью и подписями текущего языка.
function formatSize(bytes) {
  const ru = isRussian();
  return formatDataSize(bytes, {
    locale: ru ? 'ru-RU' : 'en-US',
    units: ru ? { mib: 'МБ', gib: 'ГБ' } : { mib: 'MB', gib: 'GB' },
  });
}

function localizedError(error, kind) {
  // TOO_BIG переводится по типу файла (видео 2,5 ГБ / аудио 1,5 ГБ, T15.2).
  return translate(errorKeyFor(error?.code, kind));
}

function appendSvg(container, d, size) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('fill', 'currentColor');
  path.setAttribute('d', d);
  svg.appendChild(path);
  container.appendChild(svg);
}

// Общее состояние страницы: один смонтированный блок и один открытый список.
let mounted = null;
let activeList = null;
let settleTimer = null;
let layoutObserver = null;
let modeTimer = 0;

// Предпочтения: последнее выбранное качество (внутренняя память, не настройка —
// T3.4). Загружаются один раз до первого списка; запись — при выборе в startJob.
const preferencesReady = loadPreferences();

// Дебаунс пересчёта режима: YouTube перекладывает строку действий пачками
// (иконки, счётчики), и каждый замер мог переворачивать режим — блок прыгал
// full↔compact. Один проход после затухания всплеска достаточен (разбор лога 10.12, п. 8).
const MODE_RECALC_DEBOUNCE_MS = 150;

function scheduleModeRecalc(delay = MODE_RECALC_DEBOUNCE_MS) {
  clearTimeout(modeTimer);
  modeTimer = setTimeout(() => {
    modeTimer = 0;
    if (mounted) recalculateModeForBlock(mounted.block);
  }, delay);
}

/**
 * Создаёт один combobox. Список пунктов заполняется позже через setFormats.
 * @param {'video'|'audio'} kind
 */
function createCombobox(kind) {
  const container = document.createElement('div');
  container.dataset.broloader = kind;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'broloader-trigger';
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', 'broloader-portal');
  trigger.dataset.state = 'loading';
  trigger.dataset.mode = 'full';

  const icon = document.createElement('span');
  icon.className = 'broloader-icon';
  appendSvg(icon, kind === 'video' ? VIDEO_PATH : AUDIO_PATH, 20);

  // Выбранное качество в триггере не показываем: только размер/прогресс/статус.
  const meta = document.createElement('span');
  meta.className = 'broloader-meta';

  const progress = document.createElement('div');
  progress.className = 'broloader-progress-bar';

  const chevron = document.createElement('span');
  chevron.className = 'broloader-chevron';
  appendSvg(chevron, CHEVRON_PATH, 16);

  trigger.append(icon, meta, progress, chevron);
  container.appendChild(trigger);

  const cb = {
    kind,
    formats: [],
    trigger,
    container,
    meta,
    progress,
    selectedId: null,
    currentJobId: null,
    starting: false,
    jobToken: 0,
    doneTimer: null,
    onRetry: null,
    lastState: null,
    lastReason: '',
    // Сглаживание процента: монотонно к цели, шаг ≤ 12 % (разбор лога 10.12, п. 8).
    smoother: createProgressSmoother(),
  };

  function selectedFormat() {
    return cb.formats.find((format) => format.id === cb.selectedId) ?? cb.formats[0] ?? null;
  }

  function baseLabel() {
    const fmt = selectedFormat();
    if (!fmt) return translate(kind === 'video' ? 'ariaUnavailableVideo' : 'ariaUnavailableAudio');
    const key = kind === 'video' ? 'ariaDownloadVideo' : 'ariaDownloadAudio';
    return translate(key, [fmt.label, formatSize(fmt.sizeBytes)]);
  }

  // Нет пунктов или не удалось их получить: повторный клик перезапрашивает фон.
  function baseState(reason = '') {
    if (cb.formats.length > 0) {
      setState('idle');
      return;
    }
    setState('unavailable', { reason: reason || translate('errorNoFormats') });
  }

  function setState(state, { pct = 0, reason = '' } = {}) {
    const previous = trigger.dataset.state;
    trigger.dataset.state = state;
    trigger.setAttribute('aria-busy', state === 'busy' || state === 'loading' ? 'true' : 'false');

    if (state === 'loading') {
      meta.textContent = '…';
      progress.style.width = '0%';
      trigger.title = '';
      trigger.setAttribute('aria-disabled', 'true');
      trigger.setAttribute('aria-label', translate('stateLoading'));
    } else if (state === 'busy') {
      const value = Math.max(0, Math.min(100, Math.round(pct)));
      meta.textContent = `${value} %`;
      progress.style.width = `${value}%`;
      trigger.title = translate('tooltipCancel');
      trigger.setAttribute('aria-label', translate('ariaBusy', [String(value)]));
      trigger.removeAttribute('aria-disabled');
    } else if (state === 'queued') {
      // Ждёт своей очереди (T11.2): прогресс-бара нет, клик отменяет задачу.
      meta.textContent = translate('stateQueued');
      progress.style.width = '0%';
      trigger.title = translate('tooltipCancel');
      trigger.setAttribute('aria-label', translate('ariaQueued'));
      trigger.removeAttribute('aria-disabled');
    } else if (state === 'done') {
      meta.textContent = translate('tooltipDone');
      progress.style.width = '100%';
      trigger.title = '';
      trigger.setAttribute('aria-label', translate('ariaDone'));
      trigger.removeAttribute('aria-disabled');
    } else if (state === 'error') {
      meta.textContent = translate('stateError');
      progress.style.width = '0%';
      trigger.title = reason;
      trigger.setAttribute('aria-label', translate('ariaError', [reason || translate('stateError')]));
      trigger.removeAttribute('aria-disabled');
    } else if (state === 'unavailable') {
      meta.textContent = translate('stateUnavailable');
      progress.style.width = '0%';
      trigger.title = reason;
      trigger.setAttribute('aria-disabled', 'true');
      trigger.setAttribute('aria-label', reason || translate('stateUnavailable'));
    } else {
      const fmt = selectedFormat();
      meta.textContent = fmt ? `· ${formatSize(fmt.sizeBytes)}` : '';
      progress.style.width = '0%';
      trigger.title = '';
      trigger.removeAttribute('aria-disabled');
      trigger.setAttribute('aria-label', baseLabel());
    }

    const changed = previous !== state
      || ((state === 'error' || state === 'unavailable') && reason !== cb.lastReason);
    cb.lastState = state;
    cb.lastReason = reason;

    // В компактном режиме статус (процент/готово/ошибка) важнее размера,
    // поэтому при смене состояния пересчитываем режим заново. Исключение —
    // loading → idle: блок только получил текст размера, вёрстка могла не
    // устояться, и синхронный пересчёт по промежуточному layout ронял режим;
    // отложенный проход добьёт его сам (разбор лога 10.12, пункт 8).
    if (previous !== state && mounted) {
      if (previous === 'loading' && state === 'idle') {
        scheduleModeRecalc(400);
      } else {
        const mode = recalculateModeForBlock(mounted.block);
        // В тесном режиме длинный статус не влезает: оставляем короткий маркер
        // и пересчитываем режим ещё раз, чтобы не уйти в hidden.
        if (state === 'done' && mode !== 'full') {
          meta.textContent = '✓';
          recalculateModeForBlock(mounted.block);
        } else if ((state === 'error' || state === 'unavailable') && mode === 'hidden') {
          meta.textContent = '!';
          recalculateModeForBlock(mounted.block);
        }
      }
    }

    if (changed) {
      logInfo('ui', 'state', {
        kind,
        from: previous ?? null,
        to: state,
        reason: reason || null,
        mode: trigger.dataset.mode,
        pct: state === 'busy' ? Math.round(pct) : null,
      });
    }
  }

  function updateActiveItem() {
    if (!activeList || activeList.combobox !== cb) return;
    const portal = document.getElementById('broloader-portal');
    if (!portal) return;
    const items = [...portal.children];
    items.forEach((item, index) => {
      const active = index === activeList.activeIndex;
      item.setAttribute('aria-selected', active ? 'true' : 'false');
      const check = item.querySelector('.broloader-check');
      if (check) check.textContent = active ? '✓' : '';
    });
    const item = items[activeList.activeIndex];
    if (item) {
      trigger.setAttribute('aria-activedescendant', item.id);
      item.scrollIntoView({ block: 'nearest' });
    }
  }

  function closeList({ restoreFocus = true } = {}) {
    if (!activeList || activeList.combobox !== cb) return;
    activeList = null;
    hidePortal();
    trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-activedescendant');
    if (trigger.dataset.state === 'open') baseState();
    if (restoreFocus && trigger.isConnected) trigger.focus();
  }

  function selectAt(index) {
    if (!activeList || activeList.combobox !== cb) return;
    const fmt = cb.formats[index];
    if (!fmt) return;
    cb.selectedId = fmt.id;
    logInfo('ui', 'select', { kind, id: fmt.id, label: fmt.label, sizeBytes: fmt.sizeBytes });
    closeList({ restoreFocus: false });
    startJob(fmt);
  }

  function openList() {
    const state = trigger.dataset.state;
    // busy/queued не открывают список: клик по ним отменяет задачу (T11.2).
    if (state === 'busy' || state === 'queued' || state === 'loading' || state === 'unavailable') return;
    if (cb.formats.length === 0) return;
    if (activeList && activeList.combobox !== cb) {
      activeList.combobox.closeList({ restoreFocus: false });
    }

    const portal = createPortal();
    portal.replaceChildren();
    portal.setAttribute('aria-label', translate(kind === 'video' ? 'listVideoQualities' : 'listAudioQualities'));

    const selectedIndex = Math.max(
      0,
      cb.formats.findIndex((format) => format.id === cb.selectedId),
    );

    cb.formats.forEach((fmt, index) => {
      const item = document.createElement('div');
      item.className = 'broloader-item';
      item.id = `broloader-item-${kind}-${fmt.id}`;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', index === selectedIndex ? 'true' : 'false');

      const check = document.createElement('span');
      check.className = 'broloader-check';
      check.textContent = index === selectedIndex ? '✓' : '';

      const label = document.createElement('span');
      label.className = 'broloader-item-label';
      label.textContent = `${fmt.label} · ${formatSize(fmt.sizeBytes)}`;

      item.append(check, label);
      // Сверхлимитный пункт не прячем и не блокируем: подпись объясняет
      // (лимит у видео и аудио свой — T15.2), а клик получит понятную
      // ошибку от фона (разбор лога 10.12, пункт 6).
      if (fmt.tooBig || fmt.tooLong) {
        item.classList.add('broloader-item-blocked');
        const note = document.createElement('span');
        note.className = 'broloader-item-note';
        note.textContent = translate(fmt.tooLong
          ? 'itemTooLong'
          : (kind === 'video' ? 'itemTooBigVideo' : 'itemTooBigAudio'));
        item.appendChild(note);
      }
      item.addEventListener('click', () => selectAt(index));
      item.addEventListener('mouseenter', () => {
        if (!activeList || activeList.combobox !== cb) return;
        activeList.activeIndex = index;
        updateActiveItem();
      });
      portal.appendChild(item);
    });

    activeList = { combobox: cb, activeIndex: selectedIndex };
    trigger.setAttribute('aria-expanded', 'true');
    logDebug('ui', 'list_open', { kind, count: cb.formats.length, selectedIndex });
    setState('open');
    showPortal(trigger);
    updateActiveItem();
  }

  function cancel() {
    cb.jobToken += 1;
    cb.starting = false;
    const jobId = cb.currentJobId;
    cb.currentJobId = null;
    logInfo('ui', 'cancel', { kind, jobId: jobId ?? null });
    if (jobId) sendToBackground(MESSAGE.CANCEL_JOB, { jobId }).catch(() => {});
    baseState();
  }

  /**
   * @param {{ id: string, label: string, kind: string, sizeBytes: number }} fmt
   */
  function startJob(fmt) {
    const token = cb.jobToken + 1;
    cb.jobToken = token;
    cb.currentJobId = null;
    cb.starting = true;
    cb.smoother.set(0);
    setState('busy', { pct: 0 });
    // Запоминаем выбранный пункт как значение по умолчанию (внутренняя
    // память выбора, T3.4): видео и аудио — по id. Запись асинхронная,
    // задачу не ждёт.
    rememberSelection(kind, fmt.id);
    logInfo('ui', 'start', {
      kind,
      id: fmt.id,
      label: fmt.label,
      sizeBytes: fmt.sizeBytes,
      videoId: mounted?.videoId ?? null,
    });

    sendToBackground(MESSAGE.START_JOB, {
      kind,
      id: fmt.id,
      videoId: mounted?.videoId ?? null,
    }, { timeoutMs: 30000 })
      .then((response) => {
        if (token !== cb.jobToken) return;
        cb.starting = false;
        cb.currentJobId = response?.jobId ?? null;
        // Слот был занят: задача встала в очередь (T11.1). Контрол показывает
        // «В очереди», пока pump не поднимет её — переход на busy даст
        // первый прогресс после state 'resolving'.
        if (response?.state === 'queued') setState('queued');
        logDebug('ui', 'job_started', { kind, jobId: cb.currentJobId, state: response?.state ?? null });
      })
      .catch((error) => {
        if (token !== cb.jobToken) return;
        cb.starting = false;
        logWarn('ui', 'start_error', {
          kind,
          id: fmt.id,
          code: error?.code ?? null,
          message: error?.message ?? String(error),
        });
        setState('error', { reason: localizedError(error, kind) });
      });
  }

  function onProgress(data) {
    if (!data || data.kind !== kind) return;
    const known = cb.currentJobId && data.jobId === cb.currentJobId;
    // Первый прогресс может обогнать ответ START_JOB: принимаем его, пока ждём.
    const starting = cb.starting && !cb.currentJobId;
    if (!known && !starting) return;
    if (!cb.currentJobId) cb.currentJobId = data.jobId ?? null;

    if (data.state === 'error' || data.error) {
      cb.currentJobId = null;
      cb.starting = false;
      const reason = data.error?.code
        ? translate(errorKeyFor(data.error.code, kind))
        : translate('errorUnknown');
      logWarn('ui', 'job_error', {
        kind,
        jobId: data.jobId ?? null,
        code: data.error?.code ?? null,
        message: data.error?.message ?? null,
        progress: data.progress ?? null,
      });
      setState('error', { reason });
      return;
    }

    if (data.state === 'cancelled') {
      cb.currentJobId = null;
      cb.starting = false;
      logInfo('ui', 'job_cancelled', { kind, jobId: data.jobId ?? null });
      baseState();
      return;
    }

    const pct = Math.max(0, Math.min(100, Math.round(data.progress ?? 0)));
    if (data.state === 'done' || pct >= 100) {
      cb.currentJobId = null;
      cb.starting = false;
      cb.smoother.set(100);
      logInfo('ui', 'job_done', { kind, jobId: data.jobId ?? null, progress: pct });
      setState('done');
      clearTimeout(cb.doneTimer);
      cb.doneTimer = setTimeout(() => {
        if (trigger.dataset.state === 'done') baseState();
      }, 4000);
      return;
    }

    // Сглаженный процент: без рывка на стыке стадий и без отката назад.
    setState('busy', { pct: cb.smoother.step(pct) });
  }

  // Восстанавливает активную или ожидающую задачу после перезагрузки/SPA-перехода.
  function restoreJob(job) {
    if (!job || job.kind !== kind || !job.jobId) return false;
    cb.currentJobId = job.jobId;
    cb.starting = false;
    if (job.state === 'queued') {
      // Ожидающая задача прогресса ещё не имеет: статус «В очереди» (T11.2).
      cb.smoother.set(0);
      logInfo('ui', 'job_restore', { kind, jobId: job.jobId, state: 'queued' });
      setState('queued');
      return true;
    }
    cb.smoother.set(job.progress ?? 0);
    logInfo('ui', 'job_restore', { kind, jobId: job.jobId, progress: job.progress ?? 0 });
    setState('busy', { pct: cb.smoother.value });
    return true;
  }

  // Пункт по умолчанию: последнее решение (предпочтение) в пределах лимита,
  // у аудио — mp3_192, иначе первый свободный пункт — первое нажатие не должно
  // сразу упираться в TOO_BIG (разбор лога 10.12, пункт 6).
  function preferredFormat() {
    const prefs = cachedPreferences();
    const isBlocked = (format) => Boolean(format.tooBig || format.tooLong);
    const wanted = kind === 'audio'
      ? [prefs.lastAudio, DEFAULT_AUDIO_ID]
      : [prefs.lastVideo];
    for (const id of wanted) {
      if (!id) continue;
      const remembered = cb.formats.find((format) => format.id === id && !isBlocked(format));
      if (remembered) return remembered;
    }
    return cb.formats.find((format) => !isBlocked(format)) ?? null;
  }

  /**
   * Заполняет список из ответа фона.
   * @param {{ id: string, label: string, sizeBytes: number }[]} list
   * @param {{ emptyReason?: string }} [options] причина для пустого списка:
   *   по умолчанию «форматы не найдены», у аудио передаётся «в видео нет звука».
   */
  function setFormats(list, { emptyReason = '' } = {}) {
    cb.formats = Array.isArray(list) ? list : [];
    cb.selectedId = (preferredFormat() ?? cb.formats[0])?.id ?? null;

    logInfo('ui', 'formats', {
      kind,
      count: cb.formats.length,
      selectedId: cb.selectedId,
      ids: cb.formats.map((format) => format.id),
      sizes: cb.formats.map((format) => format.sizeBytes),
    });

    const state = trigger.dataset.state;
    if (cb.formats.length === 0) {
      // busy/queued/open/done держат состояние задачи: пустой список
      // форматов его не отменяет (T11.2).
      if (state !== 'busy' && state !== 'queued' && state !== 'open' && state !== 'done') {
        setState('unavailable', { reason: emptyReason || translate('errorNoFormats') });
      }
    } else if (state === 'loading' || state === 'idle' || state === 'unavailable') {
      setState('idle');
    }
  }

  // Возвращает true, если событие обработано и его надо погасить,
  // чтобы YouTube не получил Space и не поставил видео на паузу.
  function handleKey(event) {
    if (event.key === 'Tab') {
      if (activeList && activeList.combobox === cb) closeList({ restoreFocus: false });
      return false;
    }
    const state = trigger.dataset.state;
    // Недоступный/загружающийся контрол ничего не делает, но не отдаёт Space видео:
    // иначе фокус на нём снова ставил бы ролик на паузу.
    if (state === 'unavailable' || state === 'loading') {
      const keys = ['Enter', ' ', 'ArrowDown', 'ArrowUp', 'Home', 'End', 'Escape'];
      if (event.key === 'Enter' && state === 'unavailable' && cb.onRetry) {
        cb.onRetry();
        return true;
      }
      return keys.includes(event.key);
    }

    switch (event.key) {
      case 'Enter':
      case ' ':
        // busy/queued: нажатие отменяет задачу — активную или стоящую
        // в очереди (T11.2).
        if (state === 'busy' || state === 'queued') {
          cancel();
        } else if (activeList && activeList.combobox === cb) {
          selectAt(activeList.activeIndex);
        } else {
          openList();
        }
        return true;
      case 'ArrowDown':
        if (activeList && activeList.combobox === cb) {
          activeList.activeIndex = Math.min(cb.formats.length - 1, activeList.activeIndex + 1);
          updateActiveItem();
        } else {
          openList();
        }
        return true;
      case 'ArrowUp':
        if (activeList && activeList.combobox === cb) {
          activeList.activeIndex = Math.max(0, activeList.activeIndex - 1);
          updateActiveItem();
        } else {
          openList();
        }
        return true;
      case 'Home':
        if (!activeList || activeList.combobox !== cb) return false;
        activeList.activeIndex = 0;
        updateActiveItem();
        return true;
      case 'End':
        if (!activeList || activeList.combobox !== cb) return false;
        activeList.activeIndex = cb.formats.length - 1;
        updateActiveItem();
        return true;
      case 'Escape':
        if (!activeList || activeList.combobox !== cb) return false;
        closeList();
        return true;
      default:
        return false;
    }
  }

  function destroy() {
    clearTimeout(cb.doneTimer);
    cb.jobToken += 1;
    cb.currentJobId = null;
    cb.starting = false;
    if (activeList && activeList.combobox === cb) closeList({ restoreFocus: false });
  }

  trigger.addEventListener('click', () => {
    const state = trigger.dataset.state;
    if (state === 'busy' || state === 'queued') {
      cancel();
      return;
    }
    if (state === 'open') {
      closeList();
      return;
    }
    if (state === 'unavailable') {
      cb.onRetry?.();
      return;
    }
    if (state !== 'loading') openList();
  });

  cb.setState = setState;
  cb.baseState = baseState;
  cb.openList = openList;
  cb.closeList = closeList;
  cb.handleKey = handleKey;
  cb.onProgress = onProgress;
  cb.restoreJob = restoreJob;
  cb.setFormats = setFormats;
  cb.cancel = cancel;
  cb.destroy = destroy;

  setState('loading');
  return cb;
}

function findComboboxFor(target) {
  if (!mounted || !(target instanceof Element)) return null;
  const trigger = target.closest('.broloader-trigger');
  if (!trigger) return null;
  return mounted.comboboxes.find((cb) => cb.trigger === trigger) ?? null;
}

// Слушаем клавиатуру на window в capture-фазе: так Space не доходит
// до глобальных горячих клавиш YouTube и не останавливает видео.
function onGlobalKeyDown(event) {
  const cb = findComboboxFor(event.target);
  if (!cb) return;
  if (cb.handleKey(event)) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}

function onGlobalKeyUp(event) {
  if (event.key !== ' ') return;
  if (!findComboboxFor(event.target)) return;
  // Подавляем нативный click от Space на кнопке — открытие уже обработано.
  event.preventDefault();
  event.stopImmediatePropagation();
}

function onGlobalClick(event) {
  if (!mounted || !activeList) return;
  const target = event.target;
  if (!(target instanceof Node)) return;
  if (activeList.combobox.trigger.contains(target)) return;

  const portal = document.getElementById('broloader-portal');
  if (portal && portal.contains(target)) return;

  const otherTrigger = target instanceof Element ? target.closest('.broloader-trigger') : null;
  activeList.combobox.closeList({ restoreFocus: !otherTrigger });
}

function onGlobalScroll() {
  if (activeList) positionPortal(activeList.combobox.trigger);
}

function onLayout() {
  if (!mounted) return;
  observeLayout(mounted.block);
  recalculateModeForBlock(mounted.block);
  if (activeList) positionPortal(activeList.combobox.trigger);
}

// YouTube меняет ширину кнопок и раскладку после загрузки иконок/счётчиков.
// Без наблюдателя режим остаётся посчитанным по промежуточному layout и блок
// может остаться скрытым даже при достаточном месте. Всплески наблюдателя
// сворачиваются в один отложенный проход (разбор лога 10.12, пункт 8).
function observeLayout(block) {
  if (typeof ResizeObserver === 'undefined') return;
  if (!layoutObserver) {
    layoutObserver = new ResizeObserver(() => scheduleModeRecalc());
  }
  layoutObserver.disconnect();
  const anchor = block.parentElement;
  if (anchor) layoutObserver.observe(anchor);
  const topButtons = anchor?.querySelector('#top-level-buttons-computed');
  if (topButtons) layoutObserver.observe(topButtons);
}

function onPageHide() {
  unmountControls('pagehide');
  removePortal();
}

// Перезапрос списка: клик по недоступному контролу при выданных разрешениях.
function reloadFormats() {
  if (!mounted) return;
  const { videoId, comboboxes } = mounted;
  mounted.token = {};
  for (const cb of comboboxes) cb.setState('loading');
  void loadFormats(videoId, comboboxes, mounted.token);
}

// Клик по контролу с отказанными разрешениями: просим фон запросить
// permissions.request (Firefox покажет диалог) и перезагружаем список.
// Диалог может ждать пользователя долго, поэтому таймаут щедрый.
async function requestHostPermissions() {
  if (!mounted) return;
  const { videoId, comboboxes } = mounted;
  const token = (mounted.token = {});
  for (const cb of comboboxes) cb.setState('loading');
  logInfo('ui', 'permissions_request', { videoId });
  let result = null;
  try {
    result = await sendToBackground(MESSAGE.REQUEST_PERMISSIONS, {}, { timeoutMs: 120000 });
  } catch (error) {
    logWarn('ui', 'permissions_request_failed', {
      code: error?.code ?? null,
      message: error?.message ?? String(error ?? ''),
    });
  }
  if (!mounted || mounted.token !== token) return;
  if (result?.allGranted) {
    await loadFormats(videoId, comboboxes, token);
    return;
  }
  const reason = translate('errorHostPermissions');
  for (const cb of comboboxes) cb.setState('unavailable', { reason });
}

// Запрашивает пункты и активные задачи фона. Форматы и задачи приходят
// независимо: активную загрузку надо показать даже при сбое списка.
async function loadFormats(videoId, comboboxes, token) {
  const isCurrent = () => Boolean(mounted) && mounted.token === token;
  const [video, audio] = comboboxes;

  if (!videoId) {
    const reason = translate('errorNoVideo');
    logWarn('ui', 'formats_no_video', { page: `${location.origin}${location.pathname}` });
    video.setState('unavailable', { reason });
    audio.setState('unavailable', { reason });
    return;
  }

  // Host permissions (AGENTS.md §8.6): без них фон не вытащит googlevideo,
  // и загрузки умирали бы сетевой ошибкой посреди пути. Проверка до форматов:
  // контрол уходит в unavailable с объяснением, а клик запрашивает разрешения
  // вместо перезагрузки списка.
  let permissions = null;
  try {
    permissions = await sendToBackground(MESSAGE.GET_PERMISSIONS);
  } catch {
    // Фон не ответил: о сбое сообщение скажет запрос форматов.
  }
  if (!isCurrent()) return;

  const missing = Boolean(permissions?.supported && !permissions.allGranted);
  for (const cb of comboboxes) {
    cb.onRetry = missing ? requestHostPermissions : reloadFormats;
  }

  if (missing) {
    const reason = translate('errorHostPermissions');
    logWarn('ui', 'permissions_missing', { videoId, missing: permissions?.missing ?? null });
    video.setState('unavailable', { reason });
    audio.setState('unavailable', { reason });
    return;
  }

  const [formats, jobs] = await Promise.allSettled([
    // Внутри — запрос к InnerTube со страницы: цепочка клиентов до 8 с каждый.
    sendToBackground(MESSAGE.GET_FORMATS, { videoId }, { timeoutMs: 60000 }),
    sendToBackground(MESSAGE.GET_JOBS, { videoId }),
  ]);
  if (!isCurrent()) return;
  // Предпочтения должны быть в кэше до setFormats: от них зависит пункт
  // по умолчанию (загрузка из storage.local идёт параллельно с запросом).
  await preferencesReady;

  if (formats.status === 'fulfilled') {
    const audioList = formats.value?.audio ?? [];
    video.setFormats(formats.value?.video ?? []);
    // Видео без звука: причина «в видео нет звука», а не общие «форматы не
    // найдены» — иначе непонятно, пропало аудио или сломался весь список (фаза 6).
    audio.setFormats(audioList, {
      emptyReason: video.formats.length ? translate('errorNoAudio') : '',
    });
    logInfo('ui', 'formats_loaded', {
      videoId,
      videoCount: video.formats.length,
      audioCount: audioList.length,
      jobs: jobs.status === 'fulfilled' ? (jobs.value?.length ?? 0) : null,
    });
  } else {
    const reason = localizedError(formats.reason);
    logWarn('ui', 'formats_error', {
      videoId,
      code: formats.reason?.code ?? null,
      message: formats.reason?.message ?? String(formats.reason ?? ''),
    });
    video.setState('unavailable', { reason });
    audio.setState('unavailable', { reason });
  }

  if (jobs.status === 'fulfilled') {
    for (const job of jobs.value ?? []) {
      if (job?.kind === 'video') video.restoreJob(job);
      else if (job?.kind === 'audio') audio.restoreJob(job);
    }
  } else {
    logDebug('ui', 'jobs_error', { videoId, message: String(jobs.reason ?? '') });
  }
}

/**
 * Монтирует контролы в блок. Повторный вызов для того же блока и видео ничего не делает.
 * @param {HTMLElement} block
 * @param {string|null} videoId
 */
export function mountControls(block, videoId = null) {
  if (!block) return;
  if (
    mounted &&
    mounted.block === block &&
    mounted.videoId === videoId &&
    block.querySelectorAll('.broloader-trigger').length === 2
  ) {
    // После SPA-перехода якорь мог быть заменён: перепривязываем наблюдатель.
    observeLayout(block);
    syncPillHeight(block);
    return;
  }

  unmountControls('remount');

  const video = createCombobox('video');
  const audio = createCombobox('audio');
  // replaceChildren заодно убирает контролы от предыдущего монтирования.
  block.replaceChildren(video.container, audio.container);

  const onMessage = (message) => {
    if (message?.type === MESSAGE.JOB_PROGRESS) {
      video.onProgress(message.payload);
      audio.onProgress(message.payload);
    }
    return undefined;
  };
  api.runtime.onMessage.addListener(onMessage);

  window.addEventListener('keydown', onGlobalKeyDown, true);
  window.addEventListener('keyup', onGlobalKeyUp, true);
  document.addEventListener('click', onGlobalClick, true);
  window.addEventListener('scroll', onGlobalScroll, true);
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('broloader:resize', onLayout);

  const token = {};
  mounted = { block, videoId, comboboxes: [video, audio], onMessage, token };

  video.onRetry = reloadFormats;
  audio.onRetry = reloadFormats;

  observeLayout(block);
  recalculateModeForBlock(block);
  logInfo('ui', 'mounted', {
    videoId,
    triggers: block.querySelectorAll('.broloader-trigger').length,
    mode: block.dataset.mode,
    parentId: block.parentElement?.id || null,
    parentTag: block.parentElement?.tagName?.toLowerCase() ?? null,
  });
  void loadFormats(videoId, [video, audio], token);

  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    if (mounted?.block === block) recalculateModeForBlock(block);
  }, 500);
}

/**
 * Снимает контролы и все слушатели. Вызывается перед удалением блока.
 */
export function unmountControls(reason = 'manual') {
  clearTimeout(settleTimer);
  clearTimeout(modeTimer);
  modeTimer = 0;
  if (layoutObserver) {
    layoutObserver.disconnect();
    layoutObserver = null;
  }
  if (!mounted) {
    removePortal();
    return;
  }

  if (activeList) activeList.combobox.closeList({ restoreFocus: false });
  for (const cb of mounted.comboboxes) cb.destroy();

  api.runtime.onMessage.removeListener(mounted.onMessage);
  window.removeEventListener('keydown', onGlobalKeyDown, true);
  window.removeEventListener('keyup', onGlobalKeyUp, true);
  document.removeEventListener('click', onGlobalClick, true);
  window.removeEventListener('scroll', onGlobalScroll, true);
  window.removeEventListener('pagehide', onPageHide);
  document.removeEventListener('broloader:resize', onLayout);

  logInfo('ui', 'unmounted', { reason, videoId: mounted.videoId });
  mounted = null;
  removePortal();
}

// Пересчёт режимов: сравниваем свободное место слева от кнопок с шириной блока
// (AGENTS.md §7.1). Порогов по ширине окна нет, выбор — с гистерезисом
// (shared/mode.js): в полосе 12–24 px блок держит текущий режим и не прыгает.
// Экспортируется: injector вызывает его после переноса блока в другой якорь.
export function recalculateModeForBlock(block) {
  const previous = block.dataset.mode;
  const anchor = block.parentElement;
  syncPillHeight(block, anchor);
  if (!anchor) {
    applyModeForBlock(block, 'hidden');
    if (previous !== 'hidden') {
      logInfo('ui', 'mode', { mode: 'hidden', previous, reason: 'no-anchor' });
    }
    return 'hidden';
  }

  const topButtons = anchor.querySelector('#top-level-buttons-computed');
  const anchorRect = anchor.getBoundingClientRect();
  const free = topButtons
    ? topButtons.getBoundingClientRect().left - anchorRect.left
    : anchorRect.width;
  // margin-right блока тоже занимает место: без него фактический зазор
  // между блоком и кнопками YouTube меньше 12 px и flex-wrap может сработать.
  const marginRight = Number.parseFloat(getComputedStyle(block).marginRight) || 0;

  // Каждый режим замеряем с применённым этим режимом: в скрытом блоке
  // кнопки YouTube сдвигаются влево и «свободное место» становится другим.
  const slack = {};
  for (const mode of MODES) {
    applyModeForBlock(block, mode);
    slack[mode] = free - block.scrollWidth - marginRight;
  }

  const selected = pickMode(previous, slack);
  applyModeForBlock(block, selected);

  if (selected !== previous) {
    logInfo('ui', 'mode', {
      mode: selected,
      previous: previous ?? null,
      free: Math.round(free),
      blockWidth: block.scrollWidth,
      slackFull: Math.round(slack.full),
      slackCompact: Math.round(slack.compact),
      margin: marginRight,
      viewport: window.innerWidth,
      anchorHeight: Math.round(anchorRect.height),
      hasTopButtons: Boolean(topButtons),
    });
  }
  return selected;
}

function applyModeForBlock(block, mode) {
  block.dataset.mode = mode;
  for (const container of block.querySelectorAll('[data-broloader]')) {
    const trigger = container.querySelector('.broloader-trigger');
    if (trigger) trigger.dataset.mode = mode;
  }
}
