import { MESSAGE } from '../shared/constants.js';
import { errorMessageKey } from '../shared/errors.js';
import { sendToBackground } from '../shared/messaging.js';
import { api } from '../shared/platform.js';

// Все строки интерфейса берутся из _locales, в разметке лежат только ключи.
function translate(key, substitutions) {
  return api.i18n.getMessage(key, substitutions) || key;
}

function translateOr(key, fallback) {
  return api.i18n.getMessage(key) || fallback;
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

function setStatus(text, tone) {
  if (!status) return;
  status.textContent = text;
  status.dataset.tone = tone;
}

async function checkConnection() {
  if (!pingButton) return;
  pingButton.disabled = true;
  setStatus(translate('popupPingPending'), 'pending');
  try {
    const data = await sendToBackground(MESSAGE.PING);
    setStatus(translate('popupPingOk', [data?.version ?? translate('popupUnknownVersion')]), 'ok');
  } catch (error) {
    const reason = translateOr(errorMessageKey(error.code), error.message || error.code);
    setStatus(translate('popupPingFail', [reason]), 'error');
  } finally {
    pingButton.disabled = false;
  }
}

pingButton?.addEventListener('click', checkConnection);

document.documentElement.lang = api.i18n.getUILanguage().startsWith('ru') ? 'ru' : 'en';
