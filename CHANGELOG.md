# CHANGELOG

Формат — [Keep a Changelog](https://keepachangelog.com/ru/1.1.0/), версии — по SemVer.
Правило проекта: новая функциональность поднимает минор, исправление — патч (`AGENTS.md` §3.1).

## [0.4.0] — 2026-12-11

Исправления по пункту 1 разбора лога 10.12 (`report.md`): MP4-видео не скачивалось вообще — все задачи падали `NETWORK: медиа: Failed to fetch` на `stage: mux`, `progress: 1`, без единой детали.

### Добавлено

- Повтор Range-чанка с экспоненциальным backoff (4 попытки, 500 → 1000 → 2000 мс): одна transient-ошибка больше не рвёт загрузку целиком.
- Детали в `NETWORK`/`FORBIDDEN`: `offset`, `attempt`, HTTP-статус, имя и сообщение ошибки — разбор по журналу стал возможным.
- Fallback качества: при сетевом сбое видео-потока пробуется следующий меньший пункт (1080p → 720p → …) вместо повторного того же (`job.fallback`).
- Добор muxed itag 18: если выигравший клиент InnerTube (VISIONOS) его не отдал, muxed берётся у следующего — IOS, при неудаче ANDROID (`innertube.muxed_topup`).
- `fetchWhole` и флаг `noRange`: ссылки клиента ANDROID (403 на повторные Range-запросы) качаются одним запросом без Range.

### Исправлено

- Прогресс склейки: `progressMapper` в `mux.js` читал позиционные аргументы, хотя `fetchStream` передаёт объект `{ received, total }` — на выходе NaN, контрол показывал «1 %» при 120 МБ.

## [0.3.0] — 2026-11-30

### Добавлено

- Диагностический журнал («чёрный ящик»): локальный кольцевой буфер в `storage.local` (~800 событий / 256 КБ / 100 ошибок). `warn`/`error` и ключевые переходы пишутся всегда, `debug` — по флагу; внешней телеметрии нет.
- Отчёт для агента в popup: Markdown + сырой JSONL, кнопки «Скачать отчёт», «Копировать отчёт», «Очистить журнал», «Проверить страницу» и флаг подробного журнала. Popup умеет читать журнал напрямую, если фон не отвечает.
- Сторожа: `ui.anchor_missing` / `ui.retry_exhausted` при долгом отсутствии якоря, медленный пульс после 20 с, `job.stalled` после 25 с без прогресса, `save.interrupted` при сбое downloads API, `popup.probe_failed` при молчащем content script.
- Инструментированы запуск и SPA-переходы, состояния контролов и режимы, загрузка форматов, цепочка InnerTube, кэш player, старт/этапы/повторы/ошибки задач, скачивание, склейка MP4 и MP3, offscreen и popup.
- Очистка данных перед записью: query/hash медиа-URL, токены, `visitorData`, API-ключи, cookies и названия видео не попадают в журнал (`shared/log-redact.js`).
- Тесты `test/log.test.js`: редакция URL и секретов, сериализация ошибок, сборка отчёта и JSONL (всего 34 теста).

### Изменено

- `shared/log.js` — единый API `logInfo`/`logWarn`/`logError`/`logErrorFrom`/`logDebug`, очередь с повторами и запись через фон.
- Версия `0.3.0`; `AGENTS.md` §10.1 описывает формат журнала, отчёт и сторожа; `PLAN.md` обновлён.

## [0.2.1] — 2026-11-09

### Исправлено

- Селекты показывали «Недоступно»: запрос InnerTube из service worker получал `403 Sorry…`. Player теперь запрашивает content script со страницы (same-origin), а фон кэширует ответ и выбирает форматы (`shared/innertube.js`, `MESSAGE.PLAYER_FETCH`).
- В Brave не запускался offscreen: Chromium 156 тоже выставляет `globalThis.browser`, поэтому `isFirefox` срабатывал ложно. MP3 падал с «Web Audio недоступен», MP4 — с `URL.createObjectURL is not a function`. Теперь браузер определяется по схеме `moz-extension://` (`shared/platform.js`).
- Склеенный MP4 не открывался: числовой язык исходного потока попадал в строковый `elng`, размеры боксов становились `NaN`, `moov` записывался с размером 0. Язык выставляется после `addTrack` (`background/mux.js`).
- Контролы не монтировались, если меню обёрнуто: якорь ищется через `closest('ytd-menu-renderer')` внутри `ytd-watch-metadata`, добавлены скоупные fallback'и и повторная инъекция из bfcache (`pageshow`).
- Popup: добавлены селекты качества и запуск загрузки для режима `hidden`, прогресс, «Готово», ошибка, отмена и повторный выбор того же качества.
- Новый код `PAGE_UNAVAILABLE` с локализованным текстом; таймаут `GET_FORMATS` поднят до 60 с под цепочку клиентов.
- Заголовок задачи сохраняется в `storage.session`; повторный резолв и восстановление после перезапуска используют `tabId`.

### Добавлено

- Тесты `test/innertube.test.js`: парсер `ytcfg` и валидация `videoId` (всего 28 тестов).

## [0.2.0] — 2026-11-08

### Добавлено

- Реальное скачивание MP4 (240p–1080p) и MP3 (128/192/320) прямо со страницы просмотра.
- `background/youtube-api.js`: InnerTube-цепочка `VISIONOS → IOS → ANDROID`, `visitorData` из `ytcfg`, таймаут 8 с, кэш 10 мин в `storage.session`.
- `background/formats.js` + `picker.js`: нормализация потоков, выбор H.264/AV1 ≤ 1080p, AAC для склейки, muxed-fallback, расчёт размеров.
- `background/fetch-file.js`: `Range`-чанки по 1 МиБ с прогрессом и отменой.
- `background/mux.js`: склейка MP4 через `mp4box.js` без перекодирования, faststart, пачки по 256 сэмплов / 1 МиБ.
- `background/mp3.js`: `decodeAudioData` + локальный `lamejs`, приведение к 44,1 кГц / стерео.
- `background/download.js` + `jobs.js`: сохранение через `downloads.download`, очередь задач, `storage.session`, восстановление активной загрузки после перезагрузки.
- Прогресс в контроле через `tabs.sendMessage` (троттлинг 250 мс) и `runtime.sendMessage` для popup.
- Состояния контрола `loading`/`unavailable`/`error`, отмена по клику, повтор при ошибке форматов, локализованные причины.
- Тесты `test/url.test.js`, `test/filename.test.js`, `test/picker.test.js` (всего 25 тестов).
- `src/vendor/lamejs` с лицензионной атрибуцией LGPL.

### Изменено

- `controls.js` больше не содержит placeholder-форматы: список строится только из ответа фона (`AGENTS.md` §5.9).
- `injector.js` определяет `videoId` через `parseVideoId` и перемонтирует контролы при SPA-переходах.
- `AGENTS.md` §8: клиент `VISIONOS`, роль `visitorData`, заголовки InnerTube и поведение `Range`; §9.1: чанки по 1 МиБ.
- `AGENTS.md` §3.1: зафиксировано версионирование (минор для функциональности, патч для исправлений).
- `tools/preview.js` обновлён под новые сообщения фона и показывает эталонные размеры.

### Исправлено

- Прогресс и результат задачи не теряются при засыпании service worker: состояние в `storage.session`, работа в offscreen / background page.
- Список качества не обрезается `overflow` у `ytd-menu-renderer`: портал в `body`, `position: fixed`.

## [0.1.0] — 2026-11-01

### Добавлено

- Каркас MV3 для Chrome/Brave и Firefox, сборка `esbuild`, линт `web-ext`.
- Канал сообщений `{ type, payload } → { ok, data | error }`, локали ru/en.
- Два селекта качества в блоке действий под плеером: режимы `full`/`compact`/`hidden` по замеру, портал списка, клавиатура и ARIA.
