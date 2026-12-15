# AGENTS.md — правила работы над BroLoader

Документ для ИИ-агентов и разработчиков. Читать **перед** любым изменением кода.

Источники истины: **`TASKS.md`** — задачи и рабочий план, **`docs/`** — архитектура
(появится по ходу фаз 6), **`AGENTS.md`** (этот документ) — правила.
Ссылки на `PLAN.md` ниже — временные до T6.5, когда `PLAN.md` переедет в `docs/`.

---

## 1. Что это за проект

**BroLoader** — локальное браузерное расширение (не для публикации), которое добавляет на страницу просмотра YouTube два выпадающих списка:

- **видео** — качества `1080p`, `720p`, `480p`, `360p`, `240p`, в каждом пункте указан размер файла;
- **аудио** — `MP3 128`, `MP3 192`, `MP3 320`, в каждом пункте указан размер файла.

Выбор пункта **сразу запускает скачивание**. Контролы встраиваются в штатный блок действий под плеером, слева от кнопок «нравится/поделиться», и выглядят как нативные «пилюли» YouTube. Во время работы контрол показывает прогресс, по завершении — «Готово», при ошибке — причину.

Целевые браузеры: **Brave** (Chromium) и **Firefox**. Язык интерфейса — русский (второй — английский).

Статус: **реализация** (версия `0.8.1`, кода много). Идёт рефакторинг по мультисайтовой
схеме — задачи в `TASKS.md`, история плана — в `PLAN.md` (временная ссылка, до T6.5).

---

## 2. Платформа: только Manifest V3

| Браузер | Манифест | Ограничения |
|---|---|---|
| Brave / Chrome | **MV3** | MV2 не работает с Chromium 138–139 (2025), окончательно выпилен в 151 (2026). Service worker, запрет удалённого кода |
| Firefox | **MV3** | `background.service_worker` **не поддерживается** (bug 1573659) → нужен `background.scripts` |

Правила:

1. **MV2 не использовать** — ни как основной, ни как запасной.
2. Один код, **два генерируемых манифеста** (`manifests/chrome.json`, `manifests/firefox.json`) из `manifests/base.json`.
3. Firefox-манифест содержит `browser_specific_settings.gecko`: `id`, `strict_min_version: "121.0"`, `data_collection_permissions: { "required": ["none"] }`.
4. WebAssembly допускается только локальный + `'wasm-unsafe-eval'` в CSP. Сейчас wasm не нужен (MP3 — на JS-энкодере).

---

## 3. Стек, команды, артефакты

**Vanilla ES2022 + JSDoc**, без фреймворков. Сборка — `esbuild` в IIFE (Firefox `background.scripts` не умеет ESM). Линт Firefox — `web-ext`.

```bash
node -v                 # >= 20
npm install
npm run build           # dev-сборка: dist/chrome + dist/firefox (с журналом)
npm run build:release   # релизная сборка: без журнала и диагностики
npm run verify:release  # ворота релизной сборки (tools/verify-release.mjs)
npm run dev             # build --watch
npm run lint:firefox    # web-ext lint -s dist/firefox
npm run test            # node --test: форматы, размеры, имена файлов
npm run preview         # tools/preview.js — макет контролов в живой странице
node tools/firefox-check.mjs --binary firefox-esr --label esr   # прогон dist/firefox в Firefox
```

- `npm run build` — **dev-сборка**: журнал и диагностика включены.
  `npm run build:release` — **релизная сборка**: без кода журнала, без
  диагностического UI и log-строк; проверяется `npm run verify:release`.
- `dist/` — только артефакт, руками не править.
- Манифесты не дублируются: `base.json` + оверрайды, версия из `package.json`.
- Бюджет пакета: **< 2 МБ** (mp4box.js + lamejs укладываются). Новые тяжёлые зависимости — только после обсуждения.
- Коммиты — по правилам §14.

### 3.1 Версионирование и релизы

Версия хранится только в `package.json` и подставляется в манифесты при сборке.

- **Обычные задачи версию не трогают**: `package.json` при рабочих коммитах не меняется.
- Версию, тег и GitHub Release делают **только** команды `/release` (мажор:
  `0.8.1 → 1.0.0`) и `/release_patch` (патч: `0.8.1 → 0.8.2`). Ручные
  `git tag` / `git push` вне этих команд запрещены.
- **`CHANGELOG.md`** (Keep a Changelog): после каждой задачи, меняющей продукт,
  запись добавляется в `## [Unreleased]`. Релизные команды переносят записи в
  `docs/releases/vX.Y.Z.md` и очищают файл до заголовка + пустого `Unreleased`.
- `package-lock.json` обновляется вместе с `package.json`, если менялись зависимости.

---

## 4. Структура репозитория

```
AGENTS.md  PLAN.md  package.json  build.mjs  .gitignore
manifests/{base,chrome,firefox}.json
src/
  background/{index,youtube-api,formats,picker,download,mux,mp3,jobs}.js
  offscreen/{offscreen.html,offscreen.js}
  content/{index,injector,controls,portal,style.css}
  popup/{popup.html,popup.js,popup.css}
  shared/{platform,constants,messaging,bytes,filename,errors,log}.js
  vendor/{mp4box,lamejs}
_locales/{ru,en}/messages.json
icons/{16,32,48,128}.png
tools/{preview.js,measure-dom.js,make-icons.mjs,firefox-check.mjs}
docs/screenshots/
```

> Дерево актуально на T0.1 (полное обновление — T8.1). `docs/screenshots/` будет
> удалён в T6.5: тестовые артефакты и скриншоты пишутся в `dist/screenshots/`
> (в git не попадают). `PLAN.md` существует до T6.5.

---

## 5. Жёсткие инварианты (нарушение = отказ в мерже)

1. **Никакого удалённого кода.** Только файлы пакета. Никаких `eval`, `new Function`, `import()` по http(s).
2. **Никакого `innerHTML`.** youtube.com включает Trusted Types — присваивание падает с `TypeError` (проверено). Только `createElement`/`textContent`/`append`. Правило действует и в popup/offscreen.
3. **Текст из YouTube — только `textContent`.** Название видео не интерполируется в HTML/CSS/имя файла без санитайза.
4. **Не читать и не отправлять cookies, токены, историю.** Никакой телеметрии и внешних серверов. В манифесте нет `cookies`, нет `<all_urls>`.
5. **Не ломать вёрстку YouTube.** Инъекция идемпотентна, строка действий не переносится, при нехватке места контрол уходит в компактный режим, затем в popup.
6. **Не блокировать основной поток.** Кодирование MP3 и склейка MP4 — только в offscreen (Chrome) / background page (Firefox).
7. **Не оставлять «висящих» слушателей и порталов.** Всё снимается/удаляется на `yt-navigate-start`, `yt-navigate-finish` и `pagehide`.
8. **Один канал сообщений** через `shared/messaging.js`. Прямые `chrome.runtime.sendMessage` из UI-кода запрещены.
9. **Один источник правды о форматах** — `background/formats.js` + `picker.js`. UI не решает, что качать, он лишь отображает пункты, полученные из фона.
10. **Никаких `alert`/`confirm`/`prompt`.** Все состояния — внутри контролов или в popup.

---

## 6. UI-контракт: два кастомных селекта

### 6.1 Анатомия

```
#broloader-actions                     div, display:flex, gap:8px, margin-right:8px, order:-1, flex:0 0 auto, width:fit-content
├── [data-broloader="video"]           div (relative)
│   └── button.broloader-trigger       role="combobox" aria-haspopup="listbox" aria-expanded
│       ├── svg  (иконка видео, 20×20)
│       ├── span.broloader-meta        «· 118 МБ» / «42 %» / «Готово ✓»
│       └── svg  (шеврон, 16×16)
└── [data-broloader="audio"]           аналогично: «· 5,4 МБ»
```

Выбранное качество в закрытом контроле **не показывается** — только размер, прогресс или статус. Это экономит ширину. Список **не вкладывается** в контрол: см. 6.3.

### 6.2 Состояния контрола

| Состояние | Триггер | Вид |
|---|---|---|
| `idle` | по умолчанию | иконка + размер (если влезает) + шеврон |
| `open` | клик / Enter / Space | шеврон повёрнут, список открыт, активный пункт подсвечен |
| `busy` | выбран пункт | вместо размера «42 %», тонкий прогресс-бар, `aria-busy="true"`; клик отменяет загрузку (tooltip «Нажмите, чтобы отменить») |
| `done` | загрузка завершена | «Готово ✓» на 4 с (в компактном режиме — только `✓`), затем `idle` с запомненным качеством |
| `error` | сбой | «Ошибка» красным, tooltip с причиной, клик открывает список для повтора |
| `unavailable` | видео нельзя скачать | контрол неактивен, tooltip с причиной (`LOGIN_REQUIRED`, `UNPLAYABLE`…) |

Правила:

- Выбор пункта **сразу** запускает скачивание; отдельной кнопки «Скачать» нет.
- Пока идёт загрузка этого контрола, список не открывается. Второй контрол остаётся рабочим (максимум 2 параллельные задачи).
- Состояние задачи живёт в фоне (`storage.session`), UI лишь отображает его. Перезагрузка страницы не отменяет загрузку.

### 6.3 Портал списка — обязательно

`ytd-menu-renderer` имеет `overflow: hidden auto` (проверено), поэтому список, вложенный в контрол, **обрезается** и невидим. Список рендерится порталом:

- контейнер `<div id="broloader-portal" role="listbox">` добавляется в `document.body`;
- `position: fixed`, `z-index` максимальный (например `2147483000`), **непрозрачный** фон (`--yt-spec-menu-background`);
- координаты считаются от `trigger.getBoundingClientRect()`: сначала под триггером, при нехватке места — над ним, по горизонтали прижимается к вьюпорту;
- пересчёт на `scroll` (capture) и `resize`, закрытие по клику вне и `Esc`;
- удаляется вместе с контролами при уходе со страницы.

### 6.4 Пункты списка

- Видео: только доступные высоты ≤ 1080, по убыванию: `1080p · 118 МБ`, `720p · 52 МБ`, `480p · 33 МБ`, `360p · 20 МБ`, `240p · 10 МБ`.
- Аудио: `MP3 128 · 3,6 МБ`, `MP3 192 · 5,4 МБ`, `MP3 320 · 8,9 МБ`.
- Активный пункт помечен `✓`, `aria-selected="true"`.
- Пункты с одинаковой высотой дублируются только если различаются кодеки (в MVP не дублируем).
- Если формат недоступен, пункт не показывается (список строится из ответа, а не из констант).

### 6.5 Клавиатура и доступность

`Enter`/`Space` — открыть, `ArrowUp`/`ArrowDown`/`Home`/`End` — навигация (через `aria-activedescendant`), `Enter`/`Space` — выбрать и запустить, `Esc`/клик вне — закрыть с возвратом фокуса на триггер, `Tab` — закрыть, не мешая переходу фокуса. `Space` гасится в capture-фазе, чтобы не останавливать видео горячей клавишей YouTube. Фокус-ринг видимый, `aria-label` содержит назначение и размер («Скачать видео 1080p, 118 МБ»).

### 6.6 Стили

Пилюля высотой 36 px, радиус 18 px, `background: var(--yt-spec-badge-chip-background, rgba(0,0,0,.05))`, `color: var(--yt-spec-text-primary, #0f0f0f)`, `font: 500 14px Roboto`. Новый интерфейс YouTube (2026) не отдаёт `--yt-spec-*`, поэтому есть собственные токены (`--broloader-*`) и переопределение `html[dark]`; переменные YouTube используются, если присутствуют. Префикс классов `broloader-`, никаких `yt-*` и `style-scope`.

---

## 7. DOM-контракт YouTube (проверено на живой странице)

```
ytd-watch-metadata
└── #top-row
    └── ytd-menu-renderer.style-scope.ytd-watch-metadata    flex · justify-content:flex-end · flex-wrap:wrap · overflow:hidden auto
        ├── #top-level-buttons-computed   (👍/👎 + поделиться + сохранить)
        ├── #flexible-item-buttons        (…)
        ├── yt-icon-button#button         (скрытый триггер меню)
        └── yt-button-shape               (…)
```

Правила инъекции:

- Якорь: `#top-level-buttons-computed` → `parentElement`, проверить, что это `ytd-menu-renderer`; fallback — `#actions-inner`, `#actions`; если ничего нет — тихий выход. Якорь и fallback'и считаются валидными только если **видимы** (высота > 0): на главной и каналах `ytd-watch-metadata` существует как скрытый шаблон, его `#actions-inner` имеет высоту 0 — монтаж в него оставлял контролы невидимыми.
- Наш блок — **первый ребёнок** контейнера, т.е. слева от `#top-level-buttons-computed`.
- `margin-right: 8px`, `flex: 0 0 auto`, `order: -1`. `margin-right: auto` **не использовать** (на широких экранах образуется дыра до кнопок лайков).
- Пересчёт при `yt-navigate-finish`, `yt-page-data-updated`, `yt-player-updated`, `resize` (debounce 150 мс), `MutationObserver` на `document.body` (childList/subtree) и `ResizeObserver` на якорь + `#top-level-buttons-computed` (ширина кнопок меняется после загрузки иконок и счётчиков).
- Идемпотентность: существующий `#broloader-actions` не пересоздаётся; удаление — только на `yt-navigate-start`/`pagehide`. Контролы монтируются в блок повторно, если YouTube очистил его содержимое. `MutationObserver` и polling перепроверяют якорь: если блок остался в худшем якоре (fallback вместо основного), он переносится в лучший (`action: 'moved'`) с пересчётом режима; polling не гаснет, пока блок смонтирован только во fallback.

### 7.1 Режимы — только по замеру

Ширина свободного места **сильно плавает** (замеры на одном и том же видео: 298 px и 394 px при 1440, в зависимости от состояния страницы), поэтому никаких media-query и хардкод-порогов:

```js
free = topLevelRect.left - containerRect.left;
margin = parseFloat(getComputedStyle(actionsEl).marginRight) || 0;
for (mode of ['full', 'compact']) {
  applyMode(mode);                        // показать/скрыть размер
  if (free - actionsEl.scrollWidth - margin >= 12) return mode;
}
return 'hidden';                          // в баре ничего, управление в popup
```

Замеры ширины блока (два контрола + зазор 8 px, иконка 20 px, шрифт 500/14):

| Режим | Вид | Ширина блока |
|---|---|---|
| `full` | иконка + «· 118 МБ» + шеврон | ≈ 260 px (видео 128, аудио 125) |
| `compact` | иконка + шеврон | ≈ 112 px (52 + 52 + 8) |
| `hidden` | только popup | — |

В `busy`/`done`/`error` вместо размера показывается статус, а в `compact` — ещё и без иконки/шеврона, чтобы он влезал в 112 px; выбранное качество в закрытом контроле не дублируется — список открывается по клику.

Запас 12 px обязателен и считается **с учётом `margin-right: 8px`**: при нехватке `flex-wrap` перенесёт всю строку действий — это и есть «сломанная вёрстка». Контейнер после инъекции не должен вырастать выше 60 px.

---

## 8. Сетевой контракт

Проверено на `dcKxYScvUsU` (ноябрь 2026):

- `ytInitialPlayerResponse` отдаёт `adaptiveFormats` **без** ссылок (только SABR) — WEB-клиент не годится.
- Рабочий путь — InnerTube `POST https://www.youtube.com/youtubei/v1/player?key=…&prettyPrint=false`, `credentials: 'omit'`.

| client | статус | форматов с прямой ссылкой | Range после первого запроса |
|---|---|---|---|
| `VISIONOS` 1.02 | OK (нужен `visitorData`) | 27 (1080p `avc1`, 720p, 480p, 360p, 240p, muxed, audio 140) | 206 на любой диапазон |
| `IOS` 21.26.4 | OK | 19 | 206 |
| `ANDROID` 20.10.38 | OK | 30 (вкл. muxed itag 18, до 2160p) | **403** на повторные запросы |
| `ANDROID_VR` / `TVHTML5_SIMPLY_EMBEDDED_PLAYER` | LOGIN_REQUIRED / ERROR | 0 | — |

Правила:

1. Цепочка `VISIONOS → IOS → ANDROID`; первый успешный ответ кэшировать 10 мин в `storage.session` по `videoId`.
2. Обязательные поля: `context.client`, `videoId`, `contentCheckOk: true`, `racyCheckOk: true`.
3. `VISIONOS` без `visitorData` отвечает `LOGIN_REQUIRED`. `visitorData` и `INNERTUBE_API_KEY` берутся из `ytcfg` на `https://www.youtube.com/` (`credentials: 'omit'`, кэш 10 мин), cookies не используются.
4. Заголовки для `VISIONOS`: `X-YouTube-Client-Name: 101`, `X-YouTube-Client-Version: 1.02`, `X-Goog-Visitor-Id: <visitorData>`, `X-Goog-Api-Format-Version: 2`. Заголовки `User-Agent`/`Origin` браузер игнорирует, они не нужны.
5. URL не модифицировать. При 403/410 — один повторный резолв, затем ошибка.
6. Медиа-запросы (Range, чанки по 1 МиБ) — из контекста расширения (host_permissions снимает CORS). Content script медиа не качает. `ANDROID` из-за 403 годится только как последний резерв.
7. Резерв при провале InnerTube — пассивный `webRequest.onBeforeRequest` на `*://*.googlevideo.com/videoplayback*` (в MVP не включать).
8. Сетевой сбой Range-чанка повторяется с backoff (4 попытки), в ошибке — `offset`/`attempt`/статус/имя. При сетевом провале видео-потока пробуется следующий меньший формат (`job.fallback`).
9. Если выигравший клиент не отдал muxed, itag 18 добирается у следующего (`innertube.muxed_topup`): IOS — с обычным Range, ANDROID — одним запросом без Range (флаг `noRange` у формата).

---

## 9. Форматы, склейка и размеры

### 9.1 Видео (только MP4, ≤ 1080p, H.264 + AAC)

- Видео-поток: `video/mp4` с `avc1` (приоритет), иначе `av01`; высота ≤ 1080, максимальная из доступных.
- Аудио-поток: `audio/mp4` `mp4a` (itag 140, AAC 128k) — для склейки в MP4.
- Склейка: `mp4box.js` в offscreen, **без перекодирования**, faststart (`moov` в начале).
- Быстрый путь/fallback: muxed itag 18 (360p) — один файл, без склейки, если видео-поток не найден. Muxed отсутствует у VISIONOS — добирается у IOS/ANDROID (§8.9); при сетевом сбое 1080p задача сама спускается на 720p/480p (§8.8).
- Размер = `video.contentLength + audio.contentLength` (склейка не меняет размер) либо `bitrate × approxDurationMs / 8`, если `contentLength` нет.
- Лимит файла: 600 МБ (предупреждение и отказ выше). Не держать весь файл в `ArrayBuffer`: `Range`-чанки по 1 МиБ + `Blob`-части.

### 9.2 Аудио (MP3 128/192/320, по умолчанию 192)

- Источник: itag 140 (m4a AAC), резерв — 251 (opus).
- Транскодирование: `decodeAudioData` → `lamejs` → Blob. Никакого ffmpeg.wasm.
- Размер = `bitrateKbps × durationSec / 8`.
- Приведение к 44,1 кГц, стерео (моно дублируется).

### 9.3 Форматирование размеров

Один хелпер `shared/bytes.js`: база 1024, один десятичный знак, `Intl.NumberFormat('ru-RU')`, подпись «МБ». Примеры: `118 МБ`, `5,4 МБ`, `6,6 МБ`. Тот же формат в списке, в закрытом контроле и в логах.

Эталон для тестового видео:

| Пункт | Размер |
|---|---|
| 1080p | 118 МБ |
| 720p | 52 МБ |
| 480p | 33 МБ |
| 360p | 20 МБ |
| 240p | 10 МБ |
| MP3 128 / 192 / 320 | 3,6 / 5,4 / 8,9 МБ |

---

## 10. Правила кода

- Доступ к API: `const api = globalThis.browser ?? globalThis.chrome` в `shared/platform.js`. Callback-стиль Chrome не протекает в бизнес-логику.
- Файлы `kebab-case`, функции `camelCase`, константы `SCREAMING_SNAKE`; комментарии по-русски и только «почему».
- Чистые функции (выбор формата, расчёт размера, имя файла, парсинг длительности) — с тестами в `test/`.
- Имя файла: `{title} [{videoId}] {quality}.{ext}` (например `HANABIE. - Spicy Queen [dcKxYScvUsU] 1080p.mp4`), санитайз `\/:*?"<>|` и управляющих, ≤ 180 символов, `conflictAction: 'uniquify'`.
- Все строки интерфейса — в `_locales`, в коде только ключи.
- Состояние задач — в `storage.session`, чтобы пережить сон service worker.

### 10.1 Диагностический журнал («чёрный ящик»)

- Журнал живёт **только в dev-сборке** (`npm run build`). Релизная сборка
  (`npm run build:release`) не содержит кода журнала, diagnostic-UI и log-строк;
  проверка — `npm run verify:release` (`tools/verify-release.mjs`: запрещённые
  строки журнала, DOM-хаки, удалённый код, размер < 2 МБ, манифесты).
- Все записи — только через `shared/log.js`: `logInfo`, `logWarn`, `logError`, `logErrorFrom`, `logDebug`. `warn`/`error` и ключевые переходы пишутся **всегда**, `debug` — только при флаге `debug` в `storage.local` и не чаще раза в секунду на одно `scope.event` (потолок потока, `shared/log-throttle.js`). В обычном режиме консоль молчит.
- Журнал локальный: кольцевой буфер в `storage.local` (`log:head`, `log:chunk:<n>`, `log:errors`), примерно 800 событий / 256 КБ / 100 ошибок; буфер ошибок обрезается по окну кольца — записи старше самой старой записи кольца удаляются (`pruneStaleErrors`). Никакой телеметрии и внешних отправок.
- Пишет только фон (`background/log-store.js`). Content/offscreen/popup присылают записи сообщением `LOG_APPEND`; popup для отчёта может читать storage напрямую.
- В журнал не попадают query-параметры медиа-URL, токены, `visitorData`, API-ключи, cookies и полные названия видео. Чистка — `shared/log-redact.js`, тесты — `test/log.test.js`.
- Отчёт Markdown + JSONL собирает `shared/log-report.js`; в popup кнопки «Скачать отчёт», «Копировать отчёт», «Очистить журнал», «Проверить страницу» и флаг подробного журнала.
- Сторожевые события: `ui.anchor_missing` и `ui.retry_exhausted` (блок не появляется на странице с `videoId`; на главной и в Shorts polling не запускается; у `anchor_missing` есть `reason` — `no_anchor`/`no_top_buttons`), `job.stalled` (25 с без прогресса), `popup.probe`/`popup.probe_failed` (content script не отвечает), `save.interrupted` (сбой downloads API).
- События именуются `<scope>.<event>`: `ui.inject`, `ui.state`, `formats.options`, `player.resolved`, `innertube.client_fail`, `job.error`, `mux.*`, `mp3.*`, `save.*`.

---

## 11. Как проверять

### 11.1 Установка

- Brave/Chrome: `brave://extensions` → Developer mode → Load unpacked → `dist/chrome`.
- Firefox: `about:debugging#/runtime/this-firefox` → Load Temporary Add-on → `dist/firefox/manifest.json`; либо `npm run lint:firefox`.

### 11.2 Контракт DOM (Playwright MCP или `tools/measure-dom.js`)

Открыть `https://www.youtube.com/watch?v=dcKxYScvUsU` и выполнить:

```js
const c = document.querySelector('ytd-menu-renderer.style-scope.ytd-watch-metadata');
const t = c.querySelector('#top-level-buttons-computed');
const a = document.getElementById('broloader-actions');
({
  free: t.getBoundingClientRect().left - c.getBoundingClientRect().left,
  present: !!a,
  total: a?.scrollWidth,
  wrapped: c.getBoundingClientRect().height > 60,
  portalInBody: document.getElementById('broloader-portal')?.parentElement === document.body
})
```

Ожидание: `present === true`, `wrapped === false`, `free - total >= 12`, портал — прямой ребёнок `body`, блок находится левее `#top-level-buttons-computed`. Прогнать на 896 / 1024 / 1280 / 1440 / 1920 / 2560.

### 11.3 Обязательные сценарии

1. Cold load и SPA-переходы между видео (5 подряд) — один блок, корректный `videoId`.
2. Открытие списка: не обрезан, не выходит за вьюпорт, закрывается по `Esc` и клику вне.
3. Выбор пункта → загрузка стартует сразу; прогресс; отмена; повтор.
4. MP4 1080p и MP3 192: `ffprobe` + сверка размера с подписью ±3 %.
5. Светлая/тёмная тема, масштаб 100 % и 125 %.
6. Видео без звука, live, приватное — понятные состояния, без падений.
7. Перезагрузка страницы во время кодирования MP3.
8. Firefox: те же пункты + выдача host-permission.
9. Диагностика: при долгом отсутствии селектов в журнале есть `ui.anchor_missing`; кнопка «Проверить страницу» показывает ответ content script; отчёт скачивается и не содержит URL с query, токенов и названий видео.

### 11.4 Доказательства

UI — скриншот в `dist/screenshots/` с указанием ширины окна (каталог не коммитится;
`docs/screenshots/` больше нет — удаляется в T6.5). Загрузки — вывод `ffprobe`/`ls -l` в описании задачи. «Работает у меня» без артефактов не принимается.

---

## 12. Definition of Done

- [ ] `npm run build` без warning'ов, `npm run lint:firefox` без ошибок.
- [ ] `npm run test` зелёный.
- [ ] Грузится в Brave и Firefox без ошибок в консолях.
- [ ] Два селекта на месте, список не обрезан, вёрстка не поехала на 896–2560 px.
- [ ] Выбор пункта запускает загрузку; прогресс/отмена/ошибка/повтор работают.
- [ ] MP4 1080p играет со звуком; MP3 192 корректен; размеры в списке совпадают с фактом.
- [ ] Нет `innerHTML`, `eval`, удалённых скриптов, cookies, телеметрии.
- [ ] Обновлены `TASKS.md` (чекбоксы) и `CHANGELOG.md` (`## [Unreleased]`).
- [ ] Все изменения закоммичены по правилам §14, рабочее дерево чистое (`git status` пуст).

---

## 13. Подводные камни

| Симптом | Причина | Что делать |
|---|---|---|
| `TypeError: TrustedHTML` | Trusted Types на youtube.com | только `createElement`/`textContent` |
| Список не виден | `overflow: hidden` у `ytd-menu-renderer` | портал в `body`, `position: fixed` |
| `adaptiveFormats` без `url` | SABR в WEB-клиенте | InnerTube с `ANDROID`/`IOS` |
| `LOGIN_REQUIRED` | антибот на клиенте | сменить клиент, затем понятная ошибка |
| 403/410 | истёк `expire` ссылки | один повторный резолв |
| Строка действий перенеслась | `flex-wrap` + нехватка места | режимы по замеру, запас 12 px |
| Контрол «завис» на 42 % | service worker уснул | состояние в `storage.session`, работа в offscreen |
| Расхождение A/V после склейки | разные `timescale`/`edit list` | mp4box faststart + проверка `ffprobe`, при сбое — 360p fallback |
| `browser is not defined` | namespace | `shared/platform.js` |
| Firefox не видит фон | указан только `service_worker` | дублировать `scripts` |

---

## 14. Коммиты

Репозиторий инициализируется в фазе 0: `git init -b main`. `.gitignore` (`node_modules`, `dist`, `.playwright-mcp`, `*.log`) добавляется **до** первого коммита.

### 14.1 Когда коммитить

- После каждой завершённой задачи из `TASKS.md` — обязательно (исторические чекпоинты CP0–CP9 — в `PLAN.md`, ссылка временная, до T6.5).
- После каждой логически законченной правки; не копить работу «на потом».
- Один коммит = одно изменение. Не смешивать фичу, рефакторинг и документацию в одном коммите.
- Коммит делается только из зелёного состояния: `npm run build`, `npm run test`, `npm run lint:firefox` (если менялся манифест/фон), `npm run verify:release` (если менялся журнал, диагностика или сборка), `grep -rn "innerHTML\|eval(" dist` — пусто.
- Если правка экспериментальная и ломает сборку — ветка `wip/<тема>`, в `main` такое не попадает.

### 14.2 Формат сообщения

Conventional Commits: тип на английском, описание на русском, императив, заголовок ≤ 72 символов, без точки в конце.

```
<тип>(<область>): <что сделано>

<зачем это нужно, если не очевидно>
TASKS: <T0.3>
```

| Тип | Когда |
|---|---|
| `feat` | новая функциональность (селекты, склейка, MP3) |
| `fix` | исправление поведения |
| `refactor` | изменение кода без изменения поведения |
| `perf` | производительность/память |
| `test` | тесты и фикстуры |
| `docs` | `AGENTS.md`, `TASKS.md`, `docs/`, README, CHANGELOG |
| `build` | сборка, манифесты, зависимости |
| `chore` | мелочи, не влияющие на продукт |
| `revert` | откат предыдущего коммита |

Области: `ui`, `bg`, `mux`, `mp3`, `net`, `build`, `docs`, `firefox`, `sites`, `release`.

Примеры:

```
feat(ui): два селекта качества в блоке действий

Выбор пункта сразу запускает загрузку, прогресс в контроле.
TASKS: T2.2
```

```
fix(ui): список обрезался overflow у ytd-menu-renderer

Список вынесен в портал в body с position: fixed.
TASKS: T2.2
```

```
docs: зафиксированы пороги режимов по фактическим замерам
```

### 14.3 Что не коммитить

`node_modules/`, `dist/`, `.playwright-mcp/`, `*.log`, `.DS_Store`, временные файлы, личные пути, ключи и токены. Скриншоты и тестовые артефакты **не коммитятся**: живут в `dist/screenshots/` (покрывается `dist/`).

### 14.4 Дисциплина

- Перед коммитом: `git status`, затем `git diff --staged` глазами — посторонних файлов быть не должно.
- Никаких `--no-verify`, `--amend` по чужим коммитам, `reset --hard` и force-push.
- `git push` — только по явной просьбе пользователя (или из `/release`/`/release_patch`).
- Теги: аннотированный, имя `v<версия>` — версия из `package.json` на момент тега. Ставит тег и делает push **только** `/release` или `/release_patch`; вручную — запрет.
- Атрибуция ИИ (`Co-authored-by`) не добавляется, если пользователь не попросил.
- После коммита задачи отметить `[x]` в `TASKS.md` (с датой/хешем при желании) — в тот же коммит или отдельным `docs`-коммитом.

---

## 15. Область использования

Расширение личное, не публикуется и не распространяется: ни Chrome Web Store, ни AMO, ни self-hosted обновления. Установка — только unpacked/временное дополнение на своей машине. Магазинные требования (скриншоты, политики, privacy policy) в объём работ не входят; `data_collection_permissions` указывается исключительно потому, что этого требует загрузка в Firefox.
