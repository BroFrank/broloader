// Контролы: два combobox (video/audio) с общим порталом списка.
import { api } from '../shared/platform.js';
import { MESSAGE } from '../shared/constants.js';
import { sendToBackground } from '../shared/messaging.js';
import { formatMegabytes } from '../shared/bytes.js';
import { errorMessageKey } from '../shared/errors.js';
import { createPortal, hidePortal, positionPortal, removePortal, showPortal } from './portal.js';

// Placeholder-форматы для фазы 2 (заменятся на ответ фона в фазе 3).
const VIDEO_FORMATS = [
  { id: '1080p', label: '1080p', sizeBytes: 119550750 + 3791401 }, // itag 137 + 140
  { id: '720p', label: '720p', sizeBytes: 50437025 + 3791401 },     // itag 136 + 140
  { id: '480p', label: '480p', sizeBytes: 30586155 + 3791401 },     // itag 135 + 140
  { id: '360p', label: '360p', sizeBytes: 20 * 1024 * 1024 },       // muxed 18 estimate
  { id: '240p', label: '240p', sizeBytes: 6868906 + 3791401 },      // itag 133 + 140
];

const AUDIO_FORMATS = [
  { id: 'mp3_128', label: 'MP3 128', sizeBytes: Math.round(128 * 1000 * 234.2 / 8) },
  { id: 'mp3_192', label: 'MP3 192', sizeBytes: Math.round(192 * 1000 * 234.2 / 8) },
  { id: 'mp3_320', label: 'MP3 320', sizeBytes: Math.round(320 * 1000 * 234.2 / 8) },
];

// По умолчанию видео — 1080p, аудио — MP3 192 (AGENTS.md §9.2).
const DEFAULT_INDEX = Object.freeze({ video: 0, audio: 1 });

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
 * Создаёт один combobox.
 * @param {'video'|'audio'} kind
 * @param {{ id: string, label: string, sizeBytes: number }[]} formats
 * @param {number} initialIndex
 */
function createCombobox(kind, formats, initialIndex) {
  const container = document.createElement('div');
  container.dataset.broloader = kind;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'broloader-trigger';
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', 'broloader-portal');
  trigger.dataset.state = 'idle';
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
    formats,
    trigger,
    container,
    meta,
    progress,
    selectedIndex: initialIndex,
    currentJobId: null,
    jobToken: 0,
    doneTimer: null,
  };

  function baseLabel() {
    const fmt = formats[cb.selectedIndex] ?? formats[0];
    if (!fmt) return '';
    const key = kind === 'video' ? 'ariaDownloadVideo' : 'ariaDownloadAudio';
    return translate(key, [fmt.label, formatSize(fmt.sizeBytes)]);
  }

  function setState(state, { pct = 0, reason = '' } = {}) {
    const previous = trigger.dataset.state;
    trigger.dataset.state = state;
    trigger.setAttribute('aria-busy', state === 'busy' ? 'true' : 'false');

    if (state === 'busy') {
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
      const fmt = formats[cb.selectedIndex] ?? formats[0];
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
    if (trigger.dataset.state === 'open') setState('idle');
    if (restoreFocus && trigger.isConnected) trigger.focus();
  }

  function selectAt(index) {
    if (!activeList || activeList.combobox !== cb) return;
    const fmt = formats[index];
    if (!fmt) return;
    cb.selectedIndex = index;
    closeList({ restoreFocus: false });
    startJob(fmt);
  }

  function openList() {
    if (trigger.dataset.state === 'busy' || trigger.dataset.state === 'unavailable') return;
    if (activeList && activeList.combobox !== cb) {
      activeList.combobox.closeList({ restoreFocus: false });
    }

    const portal = createPortal();
    portal.replaceChildren();
    portal.setAttribute('aria-label', translate(kind === 'video' ? 'listVideoQualities' : 'listAudioQualities'));

    formats.forEach((fmt, index) => {
      const item = document.createElement('div');
      item.className = 'broloader-item';
      item.id = `broloader-item-${kind}-${fmt.id}`;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', index === cb.selectedIndex ? 'true' : 'false');

      const check = document.createElement('span');
      check.className = 'broloader-check';
      check.textContent = index === cb.selectedIndex ? '✓' : '';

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

    activeList = { combobox: cb, activeIndex: cb.selectedIndex };
    trigger.setAttribute('aria-expanded', 'true');
    setState('open');
    showPortal(trigger);
    updateActiveItem();
  }

  function cancel() {
    cb.jobToken += 1;
    const jobId = cb.currentJobId;
    cb.currentJobId = null;
    if (jobId) sendToBackground(MESSAGE.CANCEL_JOB, { jobId }).catch(() => {});
    setState('idle');
  }

  function startJob(fmt) {
    const token = cb.jobToken + 1;
    cb.jobToken = token;
    cb.currentJobId = null;
    setState('busy', { pct: 0 });

    sendToBackground(MESSAGE.START_JOB, { kind, itag: fmt.id })
      .then((response) => {
        if (token !== cb.jobToken) return;
        cb.currentJobId = response?.jobId ?? null;
      })
      .catch((error) => {
        if (token !== cb.jobToken) return;
        const reason = translate(errorMessageKey(error.code));
        setState('error', { reason });
      });
  }

  function onProgress(data) {
    if (!data || data.kind !== kind) return;
    if (!cb.currentJobId || data.jobId !== cb.currentJobId) return;

    if (data.state === 'error' || data.error) {
      cb.currentJobId = null;
      const reason = data.error?.code
        ? translate(errorMessageKey(data.error.code))
        : translate('errorUnknown');
      setState('error', { reason });
      return;
    }

    const pct = Math.max(0, Math.min(100, Math.round(data.progress ?? 0)));
    if (data.state === 'done' || pct >= 100) {
      cb.currentJobId = null;
      setState('done');
      clearTimeout(cb.doneTimer);
      cb.doneTimer = setTimeout(() => {
        if (trigger.dataset.state === 'done') setState('idle');
      }, 4000);
      return;
    }

    setState('busy', { pct });
  }

  // Возвращает true, если событие обработано и его надо погасить,
  // чтобы YouTube не получил Space и не поставил видео на паузу.
  function handleKey(event) {
    if (event.key === 'Tab') {
      if (activeList && activeList.combobox === cb) closeList({ restoreFocus: false });
      return false;
    }
    // Недоступный контрол ничего не делает, но не отдаёт Space видео:
    // иначе фокус на нём снова ставил бы ролик на паузу.
    if (trigger.dataset.state === 'unavailable') {
      return ['Enter', ' ', 'ArrowDown', 'ArrowUp', 'Home', 'End', 'Escape'].includes(event.key);
    }

    switch (event.key) {
      case 'Enter':
      case ' ':
        if (trigger.dataset.state === 'busy') {
          cancel();
        } else if (activeList && activeList.combobox === cb) {
          selectAt(activeList.activeIndex);
        } else {
          openList();
        }
        return true;
      case 'ArrowDown':
        if (activeList && activeList.combobox === cb) {
          activeList.activeIndex = Math.min(formats.length - 1, activeList.activeIndex + 1);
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
        activeList.activeIndex = formats.length - 1;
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
    if (activeList && activeList.combobox === cb) closeList({ restoreFocus: false });
  }

  trigger.addEventListener('click', () => {
    if (trigger.dataset.state === 'busy') {
      cancel();
      return;
    }
    if (trigger.dataset.state === 'open') {
      closeList();
      return;
    }
    if (trigger.dataset.state !== 'unavailable') openList();
  });

  cb.setState = setState;
  cb.openList = openList;
  cb.closeList = closeList;
  cb.handleKey = handleKey;
  cb.onProgress = onProgress;
  cb.cancel = cancel;
  cb.destroy = destroy;

  setState('idle');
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

/**
 * Монтирует контролы в блок. Повторный вызов для того же блока ничего не делает.
 * @param {HTMLElement} block
 */
export function mountControls(block) {
  if (!block) return;
  if (mounted && mounted.block === block && block.querySelectorAll('.broloader-trigger').length === 2) {
    // После SPA-перехода якорь мог быть заменён: перепривязываем наблюдатель.
    observeLayout(block);
    return;
  }

  unmountControls();

  const video = createCombobox('video', VIDEO_FORMATS, DEFAULT_INDEX.video);
  const audio = createCombobox('audio', AUDIO_FORMATS, DEFAULT_INDEX.audio);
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

  mounted = { block, comboboxes: [video, audio], onMessage };
  observeLayout(block);
  recalculateModeForBlock(block);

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
