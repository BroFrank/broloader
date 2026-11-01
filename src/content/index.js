// Content script страницы просмотра YouTube.
import { log } from '../shared/log.js';

const MARKER_ATTRIBUTE = 'data-broloader';

function readVideoId() {
  try {
    return new URL(location.href).searchParams.get('v') ?? '';
  } catch {
    return '';
  }
}

// Маркер подтверждает загрузку контент-скрипта; фаза 2 заменит его инъекцией контролов.
document.documentElement.setAttribute(MARKER_ATTRIBUTE, 'active');
log('content', 'videoId', readVideoId() || '—');
