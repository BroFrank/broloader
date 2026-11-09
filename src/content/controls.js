// Контролы: два combobox (video/audio) с общим порталом списка.
// Пункты приходят из фона (GET_FORMATS): UI не решает, что качать (AGENTS.md §5.9).
import { api } from '../shared/platform.js';
import { MESSAGE } from '../shared/constants.js';
import { sendToBackground } from '../shared/messaging.js';
import { formatMegabytes } from '../shared/bytes.js';
import { errorMessageKey } from '../shared/errors.js';
import { createPortal, hidePortal, positionPortal, removePortal, showPortal } from './portal.js';

// По умолчанию видео — 1080p (первый пункт), аудио — MP3 192 (AGENTS.md §9.2).
const DEFAULT_AUDIO_ID = 'mp3_192';

// Режимы по замеру: полный, только иконка, скрыт (управление в popup).
const MODES = ['full', 'compact'];

const VIDEO_PATH = 'M3 6a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v1.5l3-1.8a.8.8 0 0 1 1.2.7v7.2a.8.8 0 0 1-1.2.7l-3-1.8V14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6Z';
const AUDIO_PATH = 'M14 2v8.5a3 3 0 1 1-2-2.8V3l-6 1v9a3 3 0 1 1 2-2.8V4Z';
const CHEVRON_PATH = 'M8 11.5L3.5 7a.75.75 0 0 1 1-1L8 9.5l3.5-3.5a.75.75 0 0 1 1 1Z';

function translate(key, substitutions) {
  return api.i18n.getMessage(key, substitutions) || key;
}

function isRussian() {
  return api.i18n.getUILanguage().startsWith('ru');
}

// Один формат размера на весь интерфейс, но с локалью и подписью текущего языка.
function formatSize(bytes) {
  const ru = isRussian();
  return formatMegabytes(bytes, { locale: ru ? 'ru-RU' : 'en-US', unit: ru ? 'МБ' : 'MB' });
}

function localizedError(error) {
  return translate(errorMessageKey(error?.code));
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
let layoutFrame = 0;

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

    // В компактном режиме статус (процент/готово/ошибка) важнее размера,
    // поэтому при смене состояния пересчитываем режим заново.
    if (previous !== state && mounted) {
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
    closeList({ restoreFocus: false });
    startJob(fmt);
  }

  function openList() {
    const state = trigger.dataset.state;
    if (state === 'busy' || state === 'loading' || state === 'unavailable') return;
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
    setState('open');
    showPortal(trigger);
    updateActiveItem();
  }

  function cancel() {
    cb.jobToken += 1;
    cb.starting = false;
    const jobId = cb.currentJobId;
    cb.currentJobId = null;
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
    setState('busy', { pct: 0 });

    sendToBackground(MESSAGE.START_JOB, {
      kind,
      id: fmt.id,
      videoId: mounted?.videoId ?? null,
    }, { timeoutMs: 30000 })
      .then((response) => {
        if (token !== cb.jobToken) return;
        cb.starting = false;
        cb.currentJobId = response?.jobId ?? null;
      })
      .catch((error) => {
        if (token !== cb.jobToken) return;
        cb.starting = false;
        setState('error', { reason: localizedError(error) });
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
        ? translate(errorMessageKey(data.error.code))
        : translate('errorUnknown');
      setState('error', { reason });
      return;
    }

    if (data.state === 'cancelled') {
      cb.currentJobId = null;
      cb.starting = false;
      baseState();
      return;
    }

    const pct = Math.max(0, Math.min(100, Math.round(data.progress ?? 0)));
    if (data.state === 'done' || pct >= 100) {
      cb.currentJobId = null;
      cb.starting = false;
      setState('done');
      clearTimeout(cb.doneTimer);
      cb.doneTimer = setTimeout(() => {
        if (trigger.dataset.state === 'done') baseState();
      }, 4000);
      return;
    }

    setState('busy', { pct });
  }

  // Восстанавливает активную задачу после перезагрузки/SPA-перехода.
  function restoreJob(job) {
    if (!job || job.kind !== kind || !job.jobId) return false;
    cb.currentJobId = job.jobId;
    cb.starting = false;
    setState('busy', { pct: job.progress ?? 0 });
    return true;
  }

  /**
   * Заполняет список из ответа фона.
   * @param {{ id: string, label: string, sizeBytes: number }[]} list
   */
  function setFormats(list) {
    cb.formats = Array.isArray(list) ? list : [];
    const preferred = kind === 'audio'
      ? cb.formats.find((format) => format.id === DEFAULT_AUDIO_ID) ?? cb.formats[0]
      : cb.formats[0];
    cb.selectedId = preferred?.id ?? null;

    const state = trigger.dataset.state;
    if (cb.formats.length === 0) {
      if (state !== 'busy' && state !== 'open' && state !== 'done') {
        setState('unavailable', { reason: translate('errorNoFormats') });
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
        if (state === 'busy') {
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
    if (state === 'busy') {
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
// может остаться скрытым даже при достаточном месте.
function observeLayout(block) {
  if (typeof ResizeObserver === 'undefined') return;
  if (!layoutObserver) {
    layoutObserver = new ResizeObserver(() => {
      if (layoutFrame) return;
      layoutFrame = requestAnimationFrame(() => {
        layoutFrame = 0;
        if (mounted) recalculateModeForBlock(mounted.block);
      });
    });
  }
  layoutObserver.disconnect();
  const anchor = block.parentElement;
  if (anchor) layoutObserver.observe(anchor);
  const topButtons = anchor?.querySelector('#top-level-buttons-computed');
  if (topButtons) layoutObserver.observe(topButtons);
}

function onPageHide() {
  unmountControls();
  removePortal();
}

// Запрашивает пункты и активные задачи фона. Форматы и задачи приходят
// независимо: активную загрузку надо показать даже при сбое списка.
async function loadFormats(videoId, comboboxes, token) {
  const isCurrent = () => Boolean(mounted) && mounted.token === token;
  const [video, audio] = comboboxes;

  if (!videoId) {
    const reason = translate('errorNoVideo');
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

  if (formats.status === 'fulfilled') {
    video.setFormats(formats.value?.video ?? []);
    audio.setFormats(formats.value?.audio ?? []);
  } else {
    const reason = localizedError(formats.reason);
    video.setState('unavailable', { reason });
    audio.setState('unavailable', { reason });
  }

  if (jobs.status === 'fulfilled') {
    for (const job of jobs.value ?? []) {
      if (job?.kind === 'video') video.restoreJob(job);
      else if (job?.kind === 'audio') audio.restoreJob(job);
    }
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
    return;
  }

  unmountControls();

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

  const reload = () => {
    if (!mounted || mounted.block !== block) return;
    mounted.token = {};
    video.setState('loading');
    audio.setState('loading');
    void loadFormats(videoId, [video, audio], mounted.token);
  };
  video.onRetry = reload;
  audio.onRetry = reload;

  observeLayout(block);
  recalculateModeForBlock(block);
  void loadFormats(videoId, [video, audio], token);

  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    if (mounted?.block === block) recalculateModeForBlock(block);
  }, 500);
}

/**
 * Снимает контролы и все слушатели. Вызывается перед удалением блока.
 */
export function unmountControls() {
  clearTimeout(settleTimer);
  if (layoutFrame) {
    cancelAnimationFrame(layoutFrame);
    layoutFrame = 0;
  }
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

  mounted = null;
  removePortal();
}

// Пересчёт режимов: сравниваем свободное место слева от кнопок с шириной блока
// (AGENTS.md §7.1). Порогов по ширине окна нет.
function recalculateModeForBlock(block) {
  const anchor = block.parentElement;
  if (!anchor) return 'hidden';

  const topButtons = anchor.querySelector('#top-level-buttons-computed');
  const anchorRect = anchor.getBoundingClientRect();
  const free = topButtons
    ? topButtons.getBoundingClientRect().left - anchorRect.left
    : anchorRect.width;
  // margin-right блока тоже занимает место: без него фактический зазор
  // между блоком и кнопками YouTube меньше 12 px и flex-wrap может сработать.
  const marginRight = Number.parseFloat(getComputedStyle(block).marginRight) || 0;

  for (const mode of MODES) {
    applyModeForBlock(block, mode);
    if (free - block.scrollWidth - marginRight >= 12) return mode;
  }
  applyModeForBlock(block, 'hidden');
  return 'hidden';
}

function applyModeForBlock(block, mode) {
  block.dataset.mode = mode;
  for (const container of block.querySelectorAll('[data-broloader]')) {
    const trigger = container.querySelector('.broloader-trigger');
    if (trigger) trigger.dataset.mode = mode;
  }
}
