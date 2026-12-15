# CHANGELOG

Формат — [Keep a Changelog](https://keepachangelog.com/ru/1.1.0/), версии — по SemVer.
Здесь живёт только `## [Unreleased]`: версия, тег и заметка релиза делаются командами
`/release` и `/release_patch`, которые переносят записи в `docs/releases/vX.Y.Z.md`
и очищают этот файл. Релизы архивируются в
[docs/releases/](docs/releases/README.md); сжатая история версии 0.1.0–0.8.1 —
[docs/releases/0.x.md](docs/releases/0.x.md).

## [Unreleased]

### Добавлено

- Донат-экран popup: второй экран внутри popup (не новое окно) со списком
  кошельков Solana/Bitcoin/Ethereum — усечённый адрес (полный в подсказке),
  «Копировать» через буфер обмена со статусом «Скопировано», локальные QR-коды
  по кнопке (одновременно открыт максимум один), возврат «Назад»/`Esc` с
  фокусом на кнопку доната. В манифест добавлено право `clipboardWrite` —
  без него Firefox отклонял `navigator.clipboard.writeText`. Ключи ru/en:
  `popupDonateBack`, `popupCopyAddress`, `popupCopied`, `popupCopyFail`,
  `popupShowQr`, `popupHideQr`, `popupQrAlt`.
- Popup (release-вид): шапка с логотипом и названием, описание проекта, список
  поддерживаемых сайтов из реестра `SITES` с локализованным статусом
  («работает»/«в планах»/«выключен»), кнопка «Поддержать проект» (донат-экран —
  следующая задача). Ключи `popupDescription`, `popupSitesTitle`,
  `siteStatus*`, `popupDonate` в ru/en.
- Превью (`tools/preview.js`): маршрут статики `/icons/…` и `/qr/…` — логотип
  и будущий QR видны на `/popup` без установки расширения.
- `tools/make-icons.mjs` переписан: `icons/{16,32,48,128}.png` генерируются
  ресайзом единственного источника `assets/logo/b2.png` (sharp, Lanczos,
  прозрачность сохраняется) вместо аналитического рисования стрелки/градиента —
  у расширения новый логотип. `sharp` — dev-зависимость, в рантайм-бандл не
  попадает.

### Изменено

- Popup: секция настроек YouTube удалена из разметки (данные настроек и их
  использование в контролах — задача T3.4); диагностика (пинг фона, «Проверить
  страницу», отчёты, подробный журнал) вынесена в `src/popup/diagnostics.js`
  и заполняет пустой контейнер `#diagnostics-slot` — в release-сборке слот
  останется пустым (разделение entry — фаза 4). Разметка построена без
  `innerHTML`: список сайтов и диагностика создаются через
  `createElement`/`textContent`.

### Удалено

- Локали ru/en: ключи удалённых YouTube-настроек (`popupSettingsTitle`,
  `popupSettingsDefaultVideo`, `popupSettingsDefaultAudio`, `popupSettingsTemplate`,
  `popupSettingsTemplateHint`, `popupSettingsFolderHint`, `popupSettingsLanguage`,
  `popupSettingsSaved`, `popupLanguageBrowser`) и висячий `popupHint` старого
  popup. Дисклеймер больше не упоминает настройки: «Все данные остаются на
  этой машине» / «All data stays on this machine» (T3.5). Тест паритета в
  `test/i18n.test.js`: набор ключей ru/en совпадает, строки непусты,
  плейсхолдеры одинаковы.
- Настройки YouTube (`src/shared/settings.js`, `storage.sync`): язык интерфейса
  теперь только язык браузера, шаблон имени файла — единственный дефолтный
  `{title} [{videoId}] {quality}.{ext}`. Память последнего выбора качества
  осталась как внутренняя предпочтения контролов (`src/sites/youtube/preferences.js`,
  `storage.local`, только `lastVideo`/`lastAudio`, без UI): после выбора пункта
  он снова становится значением по умолчанию. `AUDIO_BITRATES`/`DEFAULT_AUDIO_ID`
  переехали в `src/sites/youtube/constants.js`; прогрев/подписка в фоне убраны,
  `getSettings`/`setSettings`/`onSettingsChange` больше не используются
  (T3.4; ключи ru/en для удалённых настроек — чистка в T3.5, выполнена).

### Исправлено

- Аудио-список контролов YouTube и popup идёт от высокого качества к низкому
  (`MP3 320`, `MP3 192`, `MP3 128`) — как видео по высоте. Единый источник
  порядка: `AUDIO_BITRATES` в `src/sites/youtube/constants.js` объявлен по убыванию;
  UI не сортирует список, он отображает пункты из фона. Качество по умолчанию
  не изменилось — `mp3_192`. Превью (`tools/preview.js`): `AUDIO_PREVIEW`
  в том же порядке. `test/picker.test.js`: порядок, размеры по `bitrateKbps`,
  проверка «аудио по убыванию битрейта, как видео по высоте».
- Высота пилюль контролов YouTube синхронизируется с кнопками строки действий:
  `syncPillHeight` (`src/sites/youtube/content/controls.js`) меряет первую видимую
  кнопку `#top-level-buttons-computed` (замер на живой странице — 40 px против
  прежних жёстких 36) и пишет `--broloader-pill-height` в блок; `style.css`
  подставляет переменную в `height`/`border-radius` пилюли и прогресс-бара.
  Пересчёт — на монтировании, SPA-переходах, resize и смене масштаба.
- Превью (`tools/preview.js`): кнопки макета имеют реальную высоту YouTube
  (40 px) с оверрайдом `?likeheight=<px>`. `tools/measure-dom.js` печатает
  `likeHeight`/`pillHeight`/`heightDelta` — ожидание контракта `|delta| ≤ 1`.
- `background/jobs.js`: `keepAliveTick` вызывал `clearKeepAlive()` без импорта — на свежей странице Firefox будильник keep-alive, оставшийся от зомби-задачи прежнего экземпляра, не снимался (страница просыпалась бы раз в период вечно; ошибка глоталась `catch` в `index.js`). Добавлен импорт, тест `keepAliveTick` в `test/keep-alive.test.js`.
