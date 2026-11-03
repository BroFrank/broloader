// Content script страницы просмотра YouTube.
import { initInjector } from './injector.js';
import { initPortal } from './portal.js';

const MARKER_ATTRIBUTE = 'data-broloader';

// Маркер подтверждает загрузку контент-скрипта.
document.documentElement.setAttribute(MARKER_ATTRIBUTE, 'active');

// Инъекция блока и контролов: injector сам монтирует контролы,
// когда появляется якорь, и переживает SPA-переходы без пересоздания.
initInjector();
initPortal();
