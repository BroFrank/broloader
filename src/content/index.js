// Content script страницы просмотра YouTube.
import { initInjector } from './injector.js';
import { initControls } from './controls.js';
import { initPortal } from './portal.js';

const MARKER_ATTRIBUTE = 'data-broloader';

function readVideoId() {
  try {
    return new URL(location.href).searchParams.get('v') ?? '';
  } catch {
    return '';
  }
}

// Маркер подтверждает загрузку контент-скрипта; фаза 2 заменяет его инъекцией контролов.
document.documentElement.setAttribute(MARKER_ATTRIBUTE, 'active');

// Инъекция блока и контролов.
initInjector();
initPortal();
initControls();

// YouTube SPA-страница: DOM может быть не готов при document_idle.
// initControls сам ждёт появления блока (injector вставляет его при готовности якоря).
