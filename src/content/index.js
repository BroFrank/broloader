// Entry point of the content script: determines the site from the URL and
// delegates to its adapter. No site modules are imported here — only the
// site registry (src/sites/index.js) and the content adapter registry
// (src/content/sites.js), so a second site is wired in without touching
// this file (AGENTS.md §4).
import { getSiteForUrl } from '../sites/index.js';
import { initLogging, logError, logInfo } from '../shared/log.js';
import { onMessage } from '../shared/messaging.js';
import { api } from '../shared/platform.js';
import { getContentSite } from './sites.js';

initLogging({ context: 'content' });

const MARKER_ATTRIBUTE = 'data-broloader';

// The marker confirms the content script has loaded: the tools and the
// CONTENT_PING response read it.
document.documentElement.setAttribute(MARKER_ATTRIBUTE, 'active');

// Unhandled page errors must not be lost between reloads.
// We only catch our own files: YouTube's errors would flood the log.
const EXTENSION_ORIGIN = api.runtime.getURL('');

function isExtensionError(event) {
  return String(event?.filename ?? '').startsWith(EXTENSION_ORIGIN);
}

function isExtensionRejection(reason) {
  return String(reason?.stack ?? '').includes(EXTENSION_ORIGIN);
}

window.addEventListener('error', (event) => {
  if (!isExtensionError(event)) return;
  logError('content', 'unhandled_error', event?.error ?? event?.message ?? 'unknown');
});
window.addEventListener('unhandledrejection', (event) => {
  if (!isExtensionRejection(event?.reason)) return;
  logError('content', 'unhandled_rejection', event?.reason ?? 'unknown');
});

// Site from the URL (registry src/sites/index.js): the content script is
// only loaded on a supported site, but the check is made just in case.
// For an unsupported site — a quiet exit: no injection, no message replies.
const site = getSiteForUrl(location.href);
const adapter = site ? getContentSite(site.id) : null;

logInfo('content', 'boot', {
  site: site?.id ?? null,
  page: `${location.origin}${location.pathname}`,
  videoId: site?.parsePage(location.href) ?? null,
  readyState: document.readyState,
  marker: true,
});

if (site && adapter) {
  // The page issues the InnerTube request and the adapter answers it
  // (AGENTS.md §8); block injection and SPA events live inside the
  // adapter (initContentSite → injector).
  onMessage((message) => adapter.handleMessage(message));
  adapter.init();
}