// Контролы: два combobox (video/audio) с порталами списка.
import { api } from '../shared/platform.js';
import { MESSAGE } from '../shared/constants.js';
import { sendToBackground } from '../shared/messaging.js';
import { formatMegabytes } from '../shared/bytes.js';
import { errorMessageKey } from '../shared/errors.js';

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

// SVG-путь иконки (inline, viewBox 0 0 20 20).
const VIDEO_PATH = 'M10 3.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm2.8 4.7l-4.6-2.8a.75.75 0 0 0-.7.13.75.75 0 0 0-.13.7v5.6a.75.75 0 0 0 .7.7l4.6 2.8a.75.75 0 0 0 1.1-.6V8.1a.75.75 0 0 0-.3-.9Z';
const AUDIO_PATH = 'M14 2v8.5a3 3 0 1 1-2-2.8V3l-6 1v9a3 3 0 1 1 2-2.8V4Z';

// Шеврон: вниз / вверх (viewBox 0 0 16 16).
const CHEVRON_DOWN_PATH = 'M8 11.5L3.5 7a.75.75 0 0 1 1-1L8 9.5l3.5-3.5a.75.75 0 0 1 1 1Z';
const CHEVRON_UP_PATH = 'M8 4.5L3.5 9a.75.75 0 0 0 1 1L8 6.5l3.5 3.5a.75.75 0 0 0 1-1Z';

// Вспомогательная: создаёт SVG-элемент из path-d (без innerHTML).
function appendSvg(container, d) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  svg.setAttribute('width', container.className === 'broloader-chevron' ? '16' : '20');
  svg.setAttribute('height', container.className === 'broloader-chevron' ? '16' : '20');
  svg.setAttribute('viewBox', container.className === 'broloader-chevron' ? '0 0 16 16' : '0 0 20 20');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('fill', 'currentColor');
  path.setAttribute('d', d);
  svg.appendChild(path);
  container.appendChild(svg);
}

// Вспомогательная: заменяет содержимое SVG-контейнера новым path-d.
function setSvgPath(container, d) {
  const existing = container.querySelector('svg');
  if (existing) {
    const pathEl = existing.querySelector('path');
    if (pathEl) pathEl.setAttribute('d', d);
  } else {
    appendSvg(container, d);
  }
}

const STATES = ['idle', 'open', 'busy', 'done', 'error', 'unavailable'];

/**
 * Создаёт один combobox (trigger + portal).
 * @param {string} kind 'video' | 'audio'
 * @param {{ id: string, label: string, sizeBytes: number }[]} formats
 */
function createCombobox(kind, formats) {
  const container = document.createElement('div');
  container.dataset.broloader = kind;

  // Trigger button.
  const trigger = document.createElement('button');
  trigger.className = 'broloader-trigger';
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.dataset.state = 'idle';

  // Иконка (video/audio).
  const iconSvg = document.createElement('span');
  iconSvg.className = 'broloader-icon';
  appendSvg(iconSvg, kind === 'video' ? VIDEO_PATH : AUDIO_PATH);

  // Значение (качество).
  const valueSpan = document.createElement('span');
  valueSpan.className = 'broloader-value';
  valueSpan.textContent = formats[0]?.label ?? '';

  // Прогресс-бар (скрыт, показывается в состоянии busy).
  const progressBar = document.createElement('div');
  progressBar.className = 'broloader-progress-bar';
  trigger.appendChild(progressBar);

  // Размер.
  const sizeSpan = document.createElement('span');
  sizeSpan.className = 'broloader-size';
  if (formats[0]) {
    sizeSpan.textContent = `· ${formatMegabytes(formats[0].sizeBytes)}`;
  }

  // Шеврон (вниз).
  const chevronSvg = document.createElement('span');
  chevronSvg.className = 'broloader-chevron';
  appendSvg(chevronSvg, CHEVRON_DOWN_PATH);

  trigger.append(iconSvg, valueSpan, sizeSpan, chevronSvg);
  container.appendChild(trigger);

  // Портал списка (role=listbox).
  const portal = document.createElement('div');
  portal.id = 'broloader-portal';
  portal.setAttribute('role', 'listbox');
  portal.style.cssText = 'position:fixed;z-index:2147483000;visibility:hidden;opacity:0;transition:opacity .15s ease,transform .15s ease;pointer-events:none;';

  // Пункты списка.
  for (const fmt of formats) {
    const item = document.createElement('div');
    item.className = 'broloader-item';
    item.setAttribute('role', 'option');
    item.id = `item-${kind}-${fmt.id}`;
    item.dataset.value = fmt.id;
    // Галочка на активном пункте.
    const check = document.createElement('span');
    check.className = 'broloader-check';
    if (fmt === formats[0]) {
      check.textContent = '✓ ';
      item.setAttribute('aria-selected', 'true');
    } else {
      check.textContent = '';
    }
    // Label + размер.
    const labelSpan = document.createElement('span');
    labelSpan.className = 'broloader-item-label';
    labelSpan.textContent = `${fmt.label} ${formatMegabytes(fmt.sizeBytes)}`;
    item.append(check, labelSpan);
    portal.appendChild(item);
  }

  container.appendChild(portal);

  // --- Состояния и поведение ---

  let activeItemIndex = 0; // индекс активного пункта.
  let currentJobId = null; // id текущей задачи (busy).

  function setTriggerState(state) {
    trigger.dataset.state = state;
    if (STATES.includes(state)) {
      trigger.setAttribute('aria-busy', state === 'busy' ? 'true' : 'false');
    }
  }

  // Режимы по замеру: full/value/icon/hidden.
  function applyMode(mode) {
    switch (mode) {
      case 'full':
        trigger.style.display = '';
        valueSpan.style.display = '';
        sizeSpan.style.display = '';
        break;
      case 'value':
        trigger.style.display = '';
        valueSpan.style.display = '';
        sizeSpan.style.display = 'none';
        break;
      case 'icon':
        trigger.style.display = '';
        valueSpan.style.display = 'none';
        sizeSpan.style.display = 'none';
        break;
      case 'hidden':
        trigger.style.display = 'none';
        break;
    }
  }

  // Открытие/закрытие списка.
  function openList() {
    trigger.setAttribute('aria-expanded', 'true');
    setTriggerState('open');
    setSvgPath(chevronSvg, CHEVRON_UP_PATH);
    portal.style.visibility = '';
    portal.style.opacity = '1';
    portal.style.pointerEvents = '';

    // Позиционирование портала.
    positionPortal();

    // Активный пункт — первый (выбранное качество).
    activeItemIndex = 0;
    updateActiveDescendant();
  }

  function closeList() {
    trigger.setAttribute('aria-expanded', 'false');
    portal.style.visibility = 'hidden';
    portal.style.opacity = '0';
    portal.style.pointerEvents = 'none';
    setSvgPath(chevronSvg, CHEVRON_DOWN_PATH);
    // Возврат фокуса на триггер.
    trigger.focus();

    if (trigger.dataset.state === 'open') {
      setTriggerState('idle');
    }
  }

  function positionPortal() {
    const rect = trigger.getBoundingClientRect();
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;

    // Ширина портала ≈ ширина триггер + пункты.
    portal.style.width = `${Math.max(rect.width, 200)}px`;

    // По горизонтали: прижим к левому краю вьюпорта.
    let left = rect.left;
    if (left < 4) left = 4;
    if (left + portal.offsetWidth > viewportW - 4) {
      left = viewportW - portal.offsetWidth - 4;
    }

    // По вертикали: сначала под триггером, при нехватке — над.
    const spaceBelow = viewportH - rect.bottom;
    const spaceAbove = rect.top;
    const neededHeight = Math.max(spaceBelow, 150); // минимум 150px для списка.

    if (spaceBelow >= neededHeight) {
      portal.style.top = `${rect.bottom + 4}px`;
    } else if (spaceAbove >= neededHeight) {
      portal.style.top = `${rect.top - neededHeight}px`;
    } else {
      // Не хватает места ни сверху, ни снизу — показываем наверху экрана.
      portal.style.top = '4px';
    }

    portal.style.left = `${left}px`;
  }

  function updateActiveDescendant() {
    const item = portal.querySelector(`[data-value="${formats[activeItemIndex]?.id}"]`);
    if (item) {
      trigger.setAttribute('aria-activedescendant', item.id);
      // Обновляем aria-selected.
      for (const child of portal.children) {
        child.removeAttribute('aria-selected');
      }
      item.setAttribute('aria-selected', 'true');
    }
  }

  function navigateList(direction) {
    if (trigger.dataset.state !== 'open') return;
    const count = formats.length;
    activeItemIndex = Math.max(0, Math.min(count - 1, activeItemIndex + direction));
    updateActiveDescendant();
    // Скроллим активный пункт в видимую область портала.
    const item = portal.querySelector(`[data-value="${formats[activeItemIndex]?.id}"]`);
    if (item) {
      item.scrollIntoView({ block: 'nearest' });
    }
  }

  function selectItem() {
    if (trigger.dataset.state !== 'open') return;
    const fmt = formats[activeItemIndex];
    if (!fmt) return;

    // Запускаем задачу.
    startJob(fmt);
  }

  async function startJob(fmt) {
    setTriggerState('busy');
    trigger.setAttribute('aria-busy', 'true');
    trigger.title = api.i18n.getMessage('tooltipCancel') || 'Нажмите, чтобы отменить';
    closeList();

    try {
      const response = await sendToBackground(MESSAGE.START_JOB, { kind, itag: fmt.id });
      currentJobId = response?.jobId ?? null;
    } catch (error) {
      setTriggerState('error');
      trigger.title = api.i18n.getMessage(errorMessageKey(error.code)) || error.message;
    }
  }

  // Обработка JOB_PROGRESS от фона.
  function onProgress(data) {
    if (data?.jobId !== currentJobId || data?.kind !== kind) return;
    const pct = Math.round(data.progress ?? 0);
    setTriggerState('busy');
    valueSpan.textContent = `${pct} %`;
    sizeSpan.style.display = 'none'; // прогресс занимает место.
    progressBar.style.width = `${pct}%`;

    if (pct >= 100) {
      setTriggerState('done');
      trigger.title = '';
      valueSpan.textContent = api.i18n.getMessage('tooltipDone') || 'Готово ✓';
      sizeSpan.style.display = '';
      progressBar.style.width = '100%';
      currentJobId = null;
      // Через 4 с — возврат в idle.
      setTimeout(() => {
        if (trigger.dataset.state === 'done') {
          setTriggerState('idle');
          valueSpan.textContent = formats[0]?.label ?? '';
          sizeSpan.textContent = `· ${formatMegabytes(formats[0].sizeBytes)}`;
        }
      }, 4000);
    }
  }

  // Обработка отмены.
  function onCancel() {
    if (currentJobId && trigger.dataset.state === 'busy') {
      sendToBackground(MESSAGE.CANCEL_JOB, { jobId: currentJobId }).catch(() => {});
      setTriggerState('idle');
      valueSpan.textContent = formats[0]?.label ?? '';
      sizeSpan.style.display = '';
      currentJobId = null;
    }
  }

  // --- Обработчики событий ---

  trigger.addEventListener('click', () => {
    if (trigger.dataset.state === 'busy') {
      onCancel();
      return;
    }
    if (trigger.dataset.state === 'open') {
      closeList();
      return;
    }
    openList();
  });

  trigger.addEventListener('keydown', (e) => {
    switch (e.key) {
      case 'Enter':
      case ' ':
        e.preventDefault();
        if (trigger.dataset.state === 'open') selectItem();
        else openList();
        break;
      case 'ArrowDown':
        e.preventDefault();
        navigateList(1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        navigateList(-1);
        break;
      case 'Home':
        e.preventDefault();
        activeItemIndex = 0;
        updateActiveDescendant();
        break;
      case 'End':
        e.preventDefault();
        activeItemIndex = formats.length - 1;
        updateActiveDescendant();
        break;
      case 'Escape':
        closeList();
        break;
    }
  });

  // Закрытие по клику вне.
  document.addEventListener('click', (e) => {
    if (!trigger.contains(e.target) && !portal.contains(e.target)) {
      closeList();
    }
  }, true); // capture — раньше, чем другие обработчики.

  // Пересчёт позиции на scroll и resize.
  window.addEventListener('scroll', positionPortal, true);
  document.addEventListener('broloader:resize', () => {
    const block = document.getElementById('broloader-actions');
    if (block) recalculateModeForBlock(block);
    if (trigger.dataset.state === 'open') positionPortal();
  });

  // Удаление при уходе со страницы.
  window.addEventListener('pagehide', () => {
    container.remove();
    portal.remove();
  });

  return { trigger, container, onProgress };
}

// Инициализация контролов. Вызывается из content/index.js после injector.
export function initControls() {
  const block = document.getElementById('broloader-actions');
  if (block) return doInit(block);

  // YouTube SPA-страница: DOM может быть не готов при document_idle.
  // Polling — injector вставляет блок при готовности якоря (yt-navigate-finish / MutationObserver).
  let retries = 0;
  const interval = setInterval(() => {
    retries++;
    const b = document.getElementById('broloader-actions');
    if (b) { clearInterval(interval); doInit(b); }
    else if (retries > 100) { // ~20 с — выход.
      clearInterval(interval);
    }
  }, 200);

  function doInit(block) {
    // Создаём два combobox и вставляем их в блок.
  const videoCb = createCombobox('video', VIDEO_FORMATS);
  const audioCb = createCombobox('audio', AUDIO_FORMATS);

  block.appendChild(videoCb.container);
  block.appendChild(audioCb.container);

  // Пересчёт режимов по замеру (первичный).
  recalculateModeForBlock(block);

  // YouTube layout settles асинхронно — повторный пересчёт через debounce.
  let settleTimer = null;
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    recalculateModeForBlock(block);
  }, 500);

  // Слушаем JOB_PROGRESS от фона (оба контрола).
  api.runtime.onMessage.addListener((message) => {
    if (message.type === MESSAGE.JOB_PROGRESS) {
      videoCb.onProgress(message.payload);
      audioCb.onProgress(message.payload);
    }
    return undefined;
  });

  }
}

// Пересчёт режимов для блока. Вызывается из injector при resize/SPA.
function recalculateModeForBlock(block) {
  // Замер: ширина контейнера минус ширина блока.
  // Не привязываемся к кнопкам лайков — YouTube layout плавает (A/B тесты, ads).
  const anchor = block.parentElement;
  if (!anchor) return;

  for (const mode of ['full', 'value', 'icon']) {
    applyModeForBlock(block, mode);
    // Контейнер не должен переносить строку: запас ≥ 12 px до края контейнера.
    const containerWidth = anchor.getBoundingClientRect().width;
    if (containerWidth - block.scrollWidth >= 12) return;
  }
  applyModeForBlock(block, 'hidden');
}

function applyModeForBlock(block, mode) {
  for (const kind of ['video', 'audio']) {
    const cb = block.querySelector(`[data-broloader="${kind}"]`);
    if (!cb) continue;
    const trigger = cb.querySelector('.broloader-trigger');
    if (!trigger) continue;

    switch (mode) {
      case 'full':
        trigger.style.display = '';
        trigger.querySelector('.broloader-value')?.style.setProperty('display', '');
        trigger.querySelector('.broloader-size')?.style.setProperty('display', '');
        break;
      case 'value':
        trigger.style.display = '';
        trigger.querySelector('.broloader-value')?.style.setProperty('display', '');
        trigger.querySelector('.broloader-size')?.style.setProperty('display', 'none');
        break;
      case 'icon':
        trigger.style.display = '';
        trigger.querySelector('.broloader-value')?.style.setProperty('display', 'none');
        trigger.querySelector('.broloader-size')?.style.setProperty('display', 'none');
        break;
      case 'hidden':
        trigger.style.display = 'none';
        break;
    }
  }
}
