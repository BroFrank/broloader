import { api } from '../shared/platform.js';

// Все строки интерфейса берутся из _locales, в разметке лежат только ключи.
function translate(key) {
  return api.i18n.getMessage(key) || key;
}

for (const element of document.querySelectorAll('[data-i18n]')) {
  element.textContent = translate(element.dataset.i18n);
}

const hint = document.getElementById('hint');
if (hint) hint.textContent = translate('popupHint');

const version = document.getElementById('version');
if (version) version.textContent = api.runtime.getManifest().version;

document.documentElement.lang = api.i18n.getUILanguage().startsWith('ru') ? 'ru' : 'en';
