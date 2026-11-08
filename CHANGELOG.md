# CHANGELOG

Формат — [Keep a Changelog](https://keepachangelog.com/ru/1.1.0/), версии — по SemVer.
Правило проекта: новая функциональность поднимает минор, исправление — патч (`AGENTS.md` §3.1).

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
