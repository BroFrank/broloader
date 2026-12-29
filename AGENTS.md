# AGENTS.md — правила работы над BroLoader

Документ для ИИ-агентов и разработчиков. Читать **перед** любым изменением кода.

Источники истины: **`TASKS.md`** — задачи и рабочий план, **`docs/`** — архитектура
(английский; индекс — `docs/README.md`), **`AGENTS.md`** (этот документ) — правила.
История версий — в `docs/releases/`.

---

## 1. Что это за проект

**BroLoader** — локальное браузерное расширение (не для публикации), которое добавляет на страницу просмотра YouTube два выпадающих списка:

- **видео** — качества `1080p`, `720p`, `480p`, `360p`, `240p`, в каждом пункте указан размер файла;
- **аудио** — `MP3 320`, `MP3 192`, `MP3 128` (высокое качество сверху), в каждом пункте указан размер файла.

Выбор пункта **сразу запускает скачивание**; если слот занят — задача встаёт в FIFO-очередь («В очереди») и стартует автоматически после терминала текущей. Контролы встраиваются в штатный блок действий под плеером, слева от кнопок «нравится/поделиться», и выглядят как нативные «пилюли» YouTube. Во время работы контрол показывает прогресс, по завершении — «Готово», при ошибке — причину.

Целевые браузеры: **Brave** (Chromium) и **Firefox**. Язык интерфейса — русский (второй — английский); язык берётся из браузера.

Статус: **реализация** (версия `1.0.0`). Мультисайтовый рефакторинг завершён: YouTube — первый сайт в `src/sites/youtube/`, ядро (фон, контент, popup) знает о нём только через реестр сайтов и адаптеры. Архитектура готова к добавлению других сайтов — контракт в `docs/sites/adding-a-site.md`. Одновременно качается **одна задача** (остальные — в очереди), лимиты — видео **2,5 ГиБ** / аудио **1,5 ГиБ**. Медиа-пайплайн (fetch, склейка MP4, MP3) выполняется в content script страницы, результат пишется на диск через staging (OPFS, ADR-18/ADR-19). Задачи — в `TASKS.md`, решения — в `docs/decisions.md`, история версий — в `docs/releases/`.

---

## 2. Платформа: только Manifest V3

| Браузер | Манифест | Ограничения |
|---|---|---|
| Brave / Chrome | **MV3** | MV2 не работает с Chromium 138–139 (2025), окончательно выпилен в 151 (2026). Service worker, запрет удалённого кода |
| Firefox | **MV3** | `background.service_worker` **не поддерживается** (bug 1573659) → нужен `background.scripts` |

Правила:

1. **MV2 не использовать** — ни как основной, ни как запасной.
2. Один код, **два генерируемых манифеста** (`manifests/chrome.json`, `manifests/firefox.json`) из `manifests/base.json`; версия — из `package.json`.
3. Firefox-манифест содержит `browser_specific_settings.gecko`: `id`, `strict_min_version: "121.0"`, `data_collection_permissions: { "required": ["none"] }`.
4. WebAssembly допускается только локальный + `'wasm-unsafe-eval'` в CSP. Сейчас wasm не нужен (MP3 — на JS-энкодере).
5. Релизный workflow (`.github/workflows/release.yml`) по тегу `v*` собирает **`build:release`**, пакует два zip-архива и публикует GitHub Release; `workflow_dispatch` с `dry_run` только собирает артефакты.

---

## 3. Стек, команды, артефакты

**Vanilla ES2022 + JSDoc**, без фреймворков. Сборка — `esbuild` в IIFE (Firefox `background.scripts` не умеет ESM). Линт Firefox — `web-ext`.

```bash
node -v                 # >= 20
npm ci
npm run build           # dev-сборка: dist/chrome + dist/firefox (журнал и диагностика включены)
npm run dev             # build --watch
npm run build:release   # релизная сборка: без кода журнала и диагностического UI
npm run verify:release  # ворота релизной сборки (tools/verify-release.mjs)
npm run test            # node --test: юнит-тесты в test/
npm run test:popup      # headless-прогон popup на превью-стенде (tools/popup-preview-check.mjs)
npm run lint:firefox    # web-ext lint -s dist/firefox
npm run preview         # tools/preview.js — макет контролов и popup в живой странице
npm run icons           # icons/*.png из assets/logo/b5.png (tools/make-icons.mjs)
npm run qr              # assets/qr/*.svg из адресов кошельков (tools/make-qr.mjs)
npm run release         # tools/release.mjs --major: ворота, версия, тег, GitHub Release
npm run release:patch   # то же, патч-бамп
npm run release:dry     # то же, --dry-run: план без записи и push
node tools/firefox-check.mjs --binary firefox-esr --label esr   # прогон dist/firefox в Firefox
node tools/chromium-final.mjs                                     # прогон dist/chrome в Brave/Chromium
node tools/staging-check.mjs                                      # staging: зачистка временных файлов на всех исходах задачи
```

- `npm run build` — **dev-сборка**: журнал и диагностика включены.
  `npm run build:release` — **релизная сборка**: без кода журнала, без
  диагностического UI и log-строк; проверяется `npm run verify:release`.
- Точки входа различаются режимами: фон — `background/index.js` (release) /
  `index-dev.js` (dev), popup — `popup/popup.js` (release) / `popup-dev.js` (dev).
- `dist/` — только артефакт, руками не править.
- Манифесты не дублируются: `base.json` + оверрайды.
- Бюджет пакета: **< 2 МБ** (mp4box.js + lamejs укладываются). Новые тяжёлые зависимости — только после обсуждения. `sharp`, `qrcode`, `fflate`, `web-ext` — только dev.
- Коммиты — по правилам §14.

### 3.1 Версионирование и релизы

Версия хранится только в `package.json` и подставляется в манифесты при сборке.

- **Обычные коммиты версию не трогают**: `package.json` при рабочих задачах не меняется.
- Версию, аннотированный тег `vX.Y.Z`, push и GitHub Release делают **только**
  команды `/release` (мажор: `0.8.1 → 1.0.0`, затем `1.x.y → 2.0.0`) и
  `/release_patch` (патч: `0.8.1 → 0.8.2`). Ручные `git tag` / `git push`
  вне этих команд запрещены.
- **`CHANGELOG.md`** (Keep a Changelog): после каждой задачи, меняющей продукт,
  запись добавляется в `## [Unreleased]` — больше нигде. Записи пишутся
  **только на английском** (как и релизные заметки в `docs/releases/`).
  Релизные команды переносят записи в `docs/releases/vX.Y.Z.md` и очищают файл
  до заголовка + пустого `Unreleased`. Дораелизная история — `docs/releases/0.x.md`.
- `package-lock.json` обновляется вместе с `package.json`, если менялись зависимости.

---

## 4. Структура репозитория

```
AGENTS.md  TASKS.md  CHANGELOG.md  package.json  build.mjs  .gitignore
.github/workflows/release.yml        тег → build:release, zip-архивы, GitHub Release
.opencode/commands/{release,release_patch}.md
manifests/{base,chrome,firefox}.json
src/
  background/{app,index,index-dev,jobs,queue,staging,stage-host,download,media-source,mux,mp3,keep-alive,log-store,sites}.js
  content/{index,sites}.js           entry + реестр контентных адаптеров
  offscreen/{offscreen.html,offscreen.js}   мост сохранения (OPFS + blob:-URL, Chrome)
  popup/{popup.html,popup.css,popup.js,popup-dev.js,donate.js,diagnostics.js}
  diagnostics/{index,store,store-noop,noop,report,storage,env,redact,throttle,constants}.js
  shared/{platform,constants,messaging,bytes,filename,errors,i18n,log,mode,permissions,progress,wallets,base64,fetch-file}.js
  sites/index.js                     реестр сайтов: метаданные и чистые функции
  sites/youtube/{background,content}.js        адаптеры сайта
  sites/youtube/background/{api,formats,picker}.js
  sites/youtube/content/{injector,controls,portal,media-streams,pipeline,style.css}
  sites/youtube/{innertube,url,constants,preferences}.js
  vendor/lamejs/
_locales/{ru,en}/messages.json
icons/{16,32,48,128}.png             генерируются из assets/logo/b5.png
assets/logo/b5.png                   источник иконок (512×512 RGBA)
assets/qr/{solana,bitcoin,ethereum}.svg   QR доната, локальные SVG
tools/                               preview, measure-dom, firefox-check, firefox-matrix,
                                     chromium-final, popup-preview-check, staging-check,
                                     opfs-spike, make-icons, make-qr, verify-release,
                                     changelog, package, release
test/                                node --test юнит-тесты
docs/                                документация (English); индекс — docs/README.md;
                                     releases/ — архив версий
```

> Тестовые артефакты и скриншоты пишутся в `dist/screenshots/` (в git не попадают).

---

## 5. Жёсткие инварианты (нарушение = отказ в мерже)

1. **Никакого удалённого кода.** Только файлы пакета. Никаких `eval`, `new Function`, `import()` по http(s).
2. **Никакого `innerHTML`.** youtube.com включает Trusted Types — присваивание падает с `TypeError` (проверено). Только `createElement`/`textContent`/`append`. Правило действует и в popup/offscreen.
3. **Текст из YouTube — только `textContent`.** Название видео не интерполируется в HTML/CSS/имя файла без санитайза.
4. **Не читать и не отправлять cookies, токены, историю.** Никакой телеметрии и внешних серверов. В манифесте нет `cookies`, нет `<all_urls>`.
5. **Не ломать вёрстку YouTube.** Инъекция идемпотентна, строка действий не переносится, при нехватке места контрол уходит в компактный режим, затем в popup.
6. **Не блокировать страницу и основной поток.** Склейка MP4 и кодирование MP3 выполняются в content script страницы (page origin, ADR-19) с отдачей событийного цикла между чанками/батчами (`tick`); тяжёлая синхронная работа ограничена одной пачкой (≤ 1 МиБ / 256 выборок), весь файл в память не поднимается. Offscreen (Chrome) — только мост сохранения (OPFS + `blob:`-URL), в Firefox его роль играет background page.
7. **Не оставлять «висящих» слушателей и порталов.** Всё снимается/удаляется на `yt-navigate-start`, `yt-navigate-finish` и `pagehide`.
8. **Один канал сообщений** через `shared/messaging.js`. Прямые `chrome.runtime.sendMessage` из UI-кода запрещены.
9. **Один источник правды о форматах** — `src/sites/youtube/background/{formats,picker}.js` через фоновый адаптер. UI не решает, что качать, он лишь отображает пункты, полученные из фона.
10. **Никаких `alert`/`confirm`/`prompt`.** Все состояния — внутри контролов или в popup.
11. **Код сайта — только в `src/sites/<site>/`.** Ядро (`background/`, `content/`, `popup/`) не импортирует модули сайта напрямую: реестр `src/sites/index.js`, фоновый адаптер `src/background/sites.js`, контентный `src/content/sites.js`. Проверка — `test/sites.test.js`.
12. **В release-сборке нет журнала.** `build:release` не содержит кода логов, diagnostic-UI и log-строк; ворота — `npm run verify:release`.
13. **Popup — витрина**: описание, список сайтов из реестра, донат, запасное скачивание. YouTube-настроек нет; язык — из браузера; последний выбор формата — внутренняя preference (`src/sites/youtube/preferences.js`), не настройка пользователя.
14. **Адреса кошельков** (`src/shared/wallets.js`) не менять и не логировать; QR — только локальные `assets/qr/*.svg`, никаких внешних сервисов.

---

## 6. UI-контракт

### 6.1 YouTube: два кастомных селекта

Анатомия:

```
#broloader-actions                     div, display:flex, gap:8px, margin-right:8px, order:-1, flex:0 0 auto, width:fit-content
├── [data-broloader="video"]           div (relative)
│   └── button.broloader-trigger       role="combobox" aria-haspopup="listbox" aria-expanded
│       ├── svg  (иконка видео, 20×20)
│       ├── span.broloader-meta        «· 118 МБ» / «42 %» / «Готово ✓»
│       └── svg  (шеврон, 16×16)
└── [data-broloader="audio"]           аналогично: «· 5,4 МБ»
```

Выбранное качество в закрытом контроле **не показывается** — только размер, прогресс или статус. Это экономит ширину. Список **не вкладывается** в контрол — рендерится порталом (ниже).

Состояния контрола:

| Состояние | Триггер | Вид |
|---|---|---|
| `idle` | по умолчанию | иконка + размер (если влезает) + шеврон |
| `open` | клик / Enter / Space | шеврон повёрнут, список открыт, активный пункт подсвечен |
| `busy` | выбран пункт | вместо размера «42 %», тонкий прогресс-бар, `aria-busy="true"`; клик отменяет загрузку |
| `queued` | выбран пункт при занятом слоте | «В очереди», без прогресс-бара; клик/Enter/Space отменяет задачу из очереди; переход в `busy` — по первому прогрессу после взятия слота |
| `done` | загрузка завершена | «Готово ✓» на 4 с (в компактном режиме — только `✓`), затем `idle` с запомненным качеством |
| `error` | сбой | «Ошибка» красным, tooltip с причиной, клик открывает список для повтора |
| `unavailable` | видео нельзя скачать | контрол неактивен, tooltip с причиной (`LOGIN_REQUIRED`, `UNPLAYABLE`…) |

Правила: выбор пункта **сразу** запускает скачивание (отдельной кнопки «Скачать» нет); пока идёт загрузка контрола, его список не открывается. Слот один (`MAX_RUNNING_JOBS = 1`): пока активна задача, выбор во втором контроле ставит её в FIFO-очередь (`queued`, `MAX_QUEUED_JOBS = 8`, сверх предела — `TOO_MANY_JOBS`); очередь стартует автоматически после терминала активной задачи, отмена ожидающей активную не трогает. Состояния задач (включая очередь) живут в фоне (`storage.session`), UI лишь отображает их.

Портал списка обязателен: `ytd-menu-renderer` имеет `overflow: hidden auto`, поэтому список рендерится в `document.body` (`#broloader-portal`, `position: fixed`, `z-index` максимальный, непрозрачный фон), координаты — от `trigger.getBoundingClientRect()`, пересчёт на `scroll` (capture) и `resize`, закрытие по клику вне и `Esc`.

Пункты списка:

- Видео: только доступные высоты ≤ 1080, по убыванию: `1080p · 118 МБ`, `720p · 52 МБ`, `480p · 33 МБ`, `360p · 20 МБ`, `240p · 10 МБ`.
- Аудио: по убыванию качества, как видео: `MP3 320 · 8,9 МБ`, `MP3 192 · 5,4 МБ`, `MP3 128 · 3,6 МБ`. По умолчанию — `mp3_192`.
- Активный пункт помечен `✓`, `aria-selected="true"`; недоступный формат не показывается (список строится из ответа, а не из констант).
- Сверхлимитные пункты видны, но помечены и по клику получают понятную ошибку: видео > 2,5 ГиБ / аудио > 1,5 ГиБ — подпись «больше 2,5 ГБ»/«больше 1,5 ГБ» (`itemTooBigVideo`/`itemTooBigAudio`), MP3 длиннее 2 ч — «длиннее 2 ч» (`itemTooLong`); ошибка `TOO_BIG` говорит лимит своего типа («файл больше 2,5 ГБ» / «файл больше 1,5 ГБ»; `errorKeyFor(code, kind)`).

Клавиатура: `Enter`/`Space` — открыть, `ArrowUp`/`ArrowDown`/`Home`/`End` — навигация (через `aria-activedescendant`), `Enter`/`Space` — выбрать и запустить, `Esc`/клик вне — закрыть с возвратом фокуса, `Tab` — закрыть. `Space` гасится в capture-фазе. Фокус-ринг видимый, `aria-label` содержит назначение и размер.

Стили: пилюля высотой `var(--broloader-pill-height, 36px)`, радиус — половина высоты. Высота **синхронизируется с высотой кнопок действий** `#top-level-buttons-computed` по замеру (`syncPillHeight`, диапазон 28–48 px, дефолт 36) — магического числа нет. Блок `#broloader-actions` стоит `align-self: flex-start`, чтобы не растягиваться по высоте строки действий и не сдвигать пилюли вниз относительно кнопок (T16.1). `background: var(--yt-spec-badge-chip-background, rgba(0,0,0,.05))`, собственные токены `--broloader-*` и переопределение `html[dark]` (новый интерфейс YouTube не отдаёт `--yt-spec-*`). Префикс классов `broloader-`, никаких `yt-*` и `style-scope`.

Детали — `docs/ui/content-controls.md`.

### 6.2 Popup

Два экрана в `popup.html` (переключение — скрытие через `hidden`):

- `#screen-main`: шапка (логотип + имя), описание проекта, список поддерживаемых сайтов из `SITES` (название + локализованный статус), секция запасного скачивания (только на поддерживаемой странице), секция permissions, кнопка «Поддержать проект», версия, дисклеймер, пустой `#diagnostics-slot`.
- `#donate-screen` (`popup/donate.js`): кошельки из `WALLETS` — название, усечённый адрес (полный в `title` и буфер обмена), «Копировать» (`navigator.clipboard.writeText`, статус `role="status"` ≈2,5 с), «Показать QR» (локальный `qr/*.svg`, максимум один открыт), «Назад»/`Esc` — возврат на старт с фокусом на кнопку доната.

Правила: сайт и медиа-идентификатор определяются через реестр (`getSiteForUrl` + `parsePage`); в сообщения фона добавляется `siteId`; на чужой странице секция скачивания скрыта, остальное работает. Задача, запущенная при занятом слоте, получает `state: 'queued'` — статус «В очереди» и заблокированный селект; `GET_JOBS` восстанавливает и активную, и ожидающую задачу. Диагностика (`popup/diagnostics.js`: пинг, probe, отчёт, копирование, очистка, подробный журнал) монтируется **только dev-entry** — в release `#diagnostics-slot` пуст. Все тексты — через `data-i18n`; ни `innerHTML`, ни `alert`/`confirm`/`prompt`.

Детали — `docs/ui/popup.md`.

### 6.3 Диагностика — только dev

Диагностический UI и журнал существуют только в dev-сборке (`popup-dev.js`, `background/index-dev.js`). В release-сборке их нет ни в коде, ни в строках локалей — см. §10.1.

---

## 7. DOM-контракт YouTube (кратко)

Полный разбор — `docs/sites/youtube.md` (§2–§4), `docs/ui/content-controls.md`.

```
ytd-watch-metadata
└── #top-row
    └── ytd-menu-renderer.style-scope.ytd-watch-metadata    flex · justify-content:flex-end · flex-wrap:wrap · overflow:hidden auto
        ├── #top-level-buttons-computed   (👍/👎 + поделиться + сохранить)
        └── …
```

Инварианты инъекции:

- Якорь: `#top-level-buttons-computed` → `parentElement`, проверить, что это `ytd-menu-renderer`; fallback — `#actions-inner`, `#actions`; если ничего нет — тихий выход. Якорь и fallback'и валидны только если **видимы** (высота > 0): на главной и каналах `ytd-watch-metadata` существует как скрытый шаблон.
- Наш блок — **первый ребёнок** контейнера (слева от кнопок лайков); `margin-right: 8px`, `flex: 0 0 auto`, `order: -1`. `margin-right: auto` **не использовать**.
- Пересчёт: `yt-navigate-finish`, `yt-page-data-updated`, `yt-player-updated`, `resize` (debounce 150 мс), `MutationObserver` на `document.body`, `ResizeObserver` на якорь и `#top-level-buttons-computed`.
- Идемпотентность: существующий `#broloader-actions` не пересоздаётся; удаление — только на `yt-navigate-start`/`pagehide`; блок переносится из худшего якоря в лучший, пока сидит во fallback.
- Режимы (`full`/`compact`/`hidden`) — **только по замеру** свободного места, запас 12 px с учётом `margin-right`; никаких media-query и хардкод-порогов. Контейнер после инъекции — не выше 60 px.

---

## 8. Сетевой контракт (кратко)

Полный разбор с таблицей клиентов — `docs/sites/youtube.md` (§5).

- `ytInitialPlayerResponse` отдаёт `adaptiveFormats` **без** ссылок (SABR) — WEB-клиент не годится. Рабочий путь — InnerTube `POST …/youtubei/v1/player`, `credentials: 'omit'`.
- Цепочка клиентов `VISIONOS → IOS → ANDROID`; первый успешный ответ кэшировать в `storage.session` по `videoId`. `VISIONOS` требует `visitorData` и заголовки `X-YouTube-Client-Name/Version`, `X-Goog-Visitor-Id`, `X-Goog-Api-Format-Version`; `visitorData`/`INNERTUBE_API_KEY` — из `ytcfg` на `https://www.youtube.com/`. Cookies не используются.
- Обязательные поля: `context.client`, `videoId`, `contentCheckOk: true`, `racyCheckOk: true`.
- URL не модифицировать. При 403/410 — один повторный резолв, затем ошибка.
- Взятие ждущей задачи со слотом — повторный force-резолв плеера (свежие ссылки, кэш пропускается); ошибка одной задачи очереди не блокирует остальные.
- Медиа-запросы (Range, чанки по 1 МиБ) — из контекста страницы: content
  script исполняет пайплайн (`PIPELINE_RUN`/`PIPELINE_CANCEL`) и тянет
  googlevideo напрямую через `shared/fetch-file.js` (page origin, ADR-19,
  T14.3). Фон только рассылает задачу и принимает прогресс/итог
  (`PIPELINE_PROGRESS`/`PIPELINE_DONE`/`PIPELINE_FAILED`). Готовые пачки
  уходят в staged-мост `STAGED_*` (`background/stage-host.js`): хост —
  offscreen в Chrome или background page в Firefox. Совместимый транспорт
  `MEDIA_OPEN`/`MEDIA_CHUNK`/`MEDIA_ABORT` (`background/media-source.js` ↔
  `sites/youtube/content/media-streams.js`) сохранён отдельным слоем.
  Хост-разрешения остаются в манифесте как страховка.
- Сетевой сбой или зависание чанка — повтор только текущего чанка: таймаут 15 с на запрос/чтение тела, до 8 попыток с ограниченным backoff; принятые чанки, прогресс и уже скачанные потоки сохраняются. При исчерпании — понятная ошибка `NETWORK`/`TIMEOUT` с деталями (`offset`, `end`, `attempt`, `phase`, `status`). Выбранное качество автоматически не снижается: при `FORBIDDEN` (403/410) — один force-резолв и продолжение того же `optionId`, а если формат исчез — `NO_FORMATS`/`UNPLAYABLE`.
- Если выигравший клиент не отдал muxed, itag 18 добирается у следующего (`innertube.muxed_topup`; у ANDROID — без Range).

---

## 9. Форматы, склейка и размеры (кратко)

Детали — `docs/media/mp4-mux.md`, `docs/media/mp3.md`; эталонные размеры — `docs/sites/youtube.md` (§7).

- **Видео** (только MP4, ≤ 1080p): `avc1` (приоритет) иначе `av01` + аудио `mp4a` (itag 140). Склейка `mp4box.js` выполняется в content script страницы (ADR-19, T14.3), **без перекодирования**, faststart; между чанками/батчами отдаётся событийный цикл. Быстрый путь — muxed itag 18 (штатный пункт списка; тихого даунгрейда качества нет). Лимит **2,5 ГиБ** (`MAX_VIDEO_BYTES`). Результат пишется на диск через staged-мост (`STAGED_*` → `background/stage-host.js`, OPFS в `src/background/staging.js`, ADR-18/ADR-19): хост — offscreen в Chrome или background page в Firefox (offscreen медиа-запросов не делает); чанки 1 МиБ и батчи уходят в staged-файл сразу, `staging.js` сбрасывает OPFS writable каждые 32 МиБ, весь файл в `ArrayBuffer`/`Blob` не поднимается. Финальный `blob:`-URL сохраняется через `downloads.download` (`conflictAction: 'uniquify'`), на каждом исходе staged-файл удаляется и URL отзывается (`OFFSCREEN_REVOKE` в Chrome). mp4box отдаёт выборки пачками по `BATCH_SAMPLES` (256) и освобождает пачку после записи — mid-job память ограничена текущей пачкой (замер в `docs/media/mp4-mux.md`).
- **Аудио** (MP3 128/192/320, по умолчанию 192): источник itag 140, резерв 251. `decodeAudioData` → `lamejs` выполняется в content script страницы (ADR-19, T14.3), готовые пачки кадров идут через staged-мост в staged-файл на диск (ADR-18/ADR-19), приведение к 44,1 кГц/стерео. Никакого ffmpeg.wasm. Лимиты: **1,5 ГиБ** (`MAX_AUDIO_BYTES`) и 2 ч (`MAX_MP3_DURATION_SEC` — в памяти страницы живёт декодированный источник); выбранный битрейт и источник при сбое чанка не меняются.
- **Очередь**: слот один (`MAX_RUNNING_JOBS = 1`), остальные задачи — состояние `queued` в той же карте задач и в том же snapshot `storage.session`; FIFO-логика — `src/background/queue.js` (чистая), механика pump — `background/jobs.js`. Хвост ограничен `MAX_QUEUED_JOBS = 8` (дальше `TOO_MANY_JOBS`).
- **Размеры**: один хелпер `shared/bytes.js` — база 1024, один десятичный знак, `Intl.NumberFormat('ru-RU')`, подпись «МБ». Тот же формат в списке, в контроле и в логах.

---

## 10. Правила кода

- Доступ к API: `const api = globalThis.browser ?? globalThis.chrome` в `shared/platform.js`. Callback-стиль Chrome не протекает в бизнес-логику.
- Файлы `kebab-case`, функции `camelCase`, константы `SCREAMING_SNAKE`; комментарии по-русски и только «почему».
- Чистые функции (выбор формата, расчёт размера, имя файла, парсинг длительности) — с тестами в `test/`.
- Имя файла: `{title} [{videoId}] {quality}.{ext}`, санитайз `\/:*?"<>|` и управляющих, ≤ 180 символов, `conflictAction: 'uniquify'`.
- Все строки интерфейса — в `_locales`, в коде только ключи.
- Состояние задач — в `storage.session`, чтобы пережить сон service worker. Предпочтения сайта — `storage.local` (`src/sites/youtube/preferences.js`).
- Результат пишется на диск через staging (`background/staging.js`, OPFS): page-side пайплайн шлёт готовые пачки в staged-хост (offscreen в Chrome / background page в Firefox), чанки уходят в staged-файл сразу, `staging.js` сбрасывает writable на диск каждые 32 МиБ; весь файл в память не поднимается, временные файлы удаляются на каждом исходе задачи и на старте фона (`pruneStaleStaging`).
- FIFO-логика очереди — в `background/queue.js` (чистая функция над состоянием), механика слота и pump — в `background/jobs.js`.

### 10.1 Диагностический журнал («чёрный ящик») — только dev

Полное описание — `docs/logging.md`.

- Журнал живёт **только в dev-сборке** (`npm run build`). Релизная сборка
  (`npm run build:release`) не содержит кода журнала, diagnostic-UI и log-строк:
  `shared/log.js` и `background/log-store.js` (фасады над `src/diagnostics/`)
  подменяются no-op'ами алиасом esbuild, входы расщеплены
  (`index-dev.js`/`popup-dev.js`), из локалей вырезаны diagnostics-only ключи.
  Проверка — `npm run verify:release` (`tools/verify-release.mjs`: запрещённые
  строки журнала, DOM-хаки, удалённый код, размер < 2 МБ, манифесты);
  `--mode dev` требует обратного — что log-строки в бандле есть.
- Все записи — только через фасад `shared/log.js`: `logInfo`, `logWarn`, `logError`, `logErrorFrom`, `logDebug`. `warn`/`error` и ключевые переходы пишутся **всегда**, `debug` — только при флаге `debug` в `storage.local` и не чаще раза в секунду на одно `scope.event` (`diagnostics/throttle.js`). В обычном режиме консоль молчит.
- Журнал локальный: кольцевой буфер в `storage.local` (`log:head`, `log:chunk:<n>`, `log:errors`), примерно 800 событий / 256 КБ / 100 ошибок (`pruneStaleErrors`). Никакой телеметрии и внешних отправок.
- Пишет только фон (`background/log-store.js`). Content/offscreen/popup присылают записи сообщением `LOG_APPEND`; popup для отчёта может читать storage напрямую.
- В журнал не попадают query-параметры медиа-URL, токены, `visitorData`, API-ключи, cookies, адреса кошельков и полные названия видео. Чистка — `diagnostics/redact.js`, тесты — `test/log.test.js`.
- Отчёт Markdown + JSONL собирает `diagnostics/report.js`; кнопки отчёта/копирования/очистки и «Проверить страницу» — в popup только dev-сборки.
- Сторожевые события: `ui.anchor_missing` (с `reason`) и `ui.retry_exhausted`, `job.stalled` (25 с без прогресса), `job.zombie` (восстановленная running-задача без контроллера — 60 с молчания, терминальный `INTERRUPTED`, очередь дренируется), `popup.probe`/`popup.probe_failed`, `save.interrupted`.
- События именуются `<scope>.<event>`: `ui.inject`, `ui.state`, `formats.options`, `player.resolved`, `innertube.client_fail`, `job.error`, `job.queued`, `mux.*`, `mp3.*`, `staging.*`, `save.*`.

---

## 11. Как проверять

### 11.1 Установка

- Из zip (GitHub Releases): распаковать, `manifest.json` в корне папки — Brave/Chrome: `brave://extensions` → Developer mode → Load unpacked; Firefox: `about:debugging#/runtime/this-firefox` → Load Temporary Add-on.
- Из сборки: `dist/chrome` / `dist/firefox/manifest.json` теми же способами; либо `npm run lint:firefox`.

### 11.2 Контракт DOM (Playwright MCP или `tools/measure-dom.js`)

Открыть `https://www.youtube.com/watch?v=dcKxYScvUsU` и выполнить:

```js
const c = document.querySelector('ytd-menu-renderer.style-scope.ytd-watch-metadata');
const t = c.querySelector('#top-level-buttons-computed');
const a = document.getElementById('broloader-actions');
const like = t.querySelector('button')?.getBoundingClientRect();
const pill = a?.querySelector('.broloader-trigger')?.getBoundingClientRect();
({
  free: t.getBoundingClientRect().left - c.getBoundingClientRect().left,
  present: !!a,
  total: a?.scrollWidth,
  wrapped: c.getBoundingClientRect().height > 60,
  likeHeight: like?.height,
  pillHeight: pill?.height,
  likeTop: like?.top,
  pillTop: pill?.top,
  likeBottom: like?.bottom,
  pillBottom: pill?.bottom,
  likeCenter: like ? (like.top + like.bottom) / 2 : null,
  pillCenter: pill ? (pill.top + pill.bottom) / 2 : null,
  portalInBody: document.getElementById('broloader-portal')?.parentElement === document.body
})
```

Ожидание: `present === true`, `wrapped === false`, `free - total >= 12`, `|likeHeight − pillHeight| <= 1`, `|likeTop − pillTop| <= 1`, `|likeBottom − pillBottom| <= 1`, `|likeCenter − pillCenter| <= 1`, портал — прямой ребёнок `body`, блок левее `#top-level-buttons-computed`. Прогнать на 896 / 1024 / 1280 / 1440 / 1920 / 2560.

### 11.3 Обязательные сценарии

1. Cold load и SPA-переходы между видео (5 подряд) — один блок, корректный `videoId`.
2. Открытие списка: не обрезан, не выходит за вьюпорт, закрывается по `Esc` и клику вне; пилюли совпадают с кнопками действий по высоте, верху, низу и центру (±1 px).
3. Аудио-список: `320 → 192 → 128`, по умолчанию `mp3_192`; клавиатура (`ArrowUp/Down`, `Home`, `End`) работает.
4. Выбор пункта → загрузка стартует сразу; прогресс; отмена; повтор; сбой или зависание одного чанка повторяется (8 попыток × 15 с, ограниченный backoff) без потери прогресса и без снижения качества.
5. Очередь: видео в слоте → выбор аудио → «В очереди» → аудио стартует после завершения видео; отмена ожидающей задачи активную не трогает; сверх `MAX_QUEUED_JOBS` — `TOO_MANY_JOBS`.
6. MP4 1080p/720p и MP3 192/320: `ffprobe` + сверка размера с подписью ±3 %; выбранные качество и битрейт не подменяются.
7. Светлая/тёмная тема, масштаб 100 % и 125 %.
8. Видео без звука, live, приватное — понятные состояния, без падений.
9. Перезагрузка страницы во время кодирования MP3.
10. Popup: описание, список сайтов, донат-экран (копирование, QR, «Назад», `Esc`), запасное скачивание на watch-странице и его отсутствие на чужой; ширины 320–400 px.
11. Firefox: те же пункты + выдача host-permission.
12. Диагностика (dev): `ui.anchor_missing` при долгом отсутствии селектов; «Проверить страницу» показывает ответ content script; отчёт не содержит URL с query, токенов, кошельков и названий видео.
13. Staging: временные файлы OPFS удалены после done/error/cancel и на старте фона (`node tools/staging-check.mjs`, включая масштаб 2,5 ГиБ); память вкладки (пайплайн) и хоста staged-файла (offscreen/background) не растёт с размером файла.

### 11.4 Ворота сборки

Перед коммитом задачи, меняющей сборку/журнал/диагностику: `npm run build` и `npm run build:release` без warning'ов; `npm run verify:release` — 20/20; `grep -rn "innerHTML\|eval(" dist` — пусто; в release-dist нет `log:head`/`log:errors`/`log:chunk:`/`LOG_APPEND`/`broloader-log`/`popupDiagnostics`. Артефакты релиза — `node tools/package.mjs`: `manifest.json` в корне каждого zip, версия = `package.json`, размер < 2 МБ.

### 11.5 Доказательства

UI — скриншот в `dist/screenshots/` с указанием ширины окна (каталог не коммитится).
Загрузки — вывод `ffprobe`/`ls -l` в описании задачи. «Работает у меня» без артефактов не принимается.

---

## 12. Definition of Done

- [ ] `npm run build` и `npm run build:release` без warning'ов; `npm run verify:release` зелёный.
- [ ] `npm run test` зелёный; `npm run lint:firefox` без ошибок.
- [ ] Грузится в Brave и Firefox без ошибок в консолях.
- [ ] Два селекта на месте, список не обрезан, высота пилюль = высоте кнопок действий, вёрстка не поехала на 896–2560 px.
- [ ] Выбор пункта запускает загрузку; прогресс/отмена/ошибка/повтор работают.
- [ ] MP4 1080p играет со звуком; MP3 192 корректен; размеры в списке совпадают с фактом.
- [ ] Popup: описание, сайты, донат (копирование/QR/назад), запасное скачивание; в release-виде нет диагностики и настроек.
- [ ] Нет `innerHTML`, `eval`, удалённых скриптов, cookies, телеметрии; в release нет строк журнала.
- [ ] Обновлены `TASKS.md` (чекбоксы) и `CHANGELOG.md` (`## [Unreleased]`); затронутая документация `docs/` актуальна.
- [ ] Все изменения закоммичены по правилам §14, рабочее дерево чистое (`git status` пуст).

---

## 13. Подводные камни

| Симптом | Причина | Что делать |
|---|---|---|
| `TypeError: TrustedHTML` | Trusted Types на youtube.com | только `createElement`/`textContent` |
| Список не виден | `overflow: hidden` у `ytd-menu-renderer` | портал в `body`, `position: fixed` |
| `adaptiveFormats` без `url` | SABR в WEB-клиенте | InnerTube: `VISIONOS → IOS → ANDROID` |
| `LOGIN_REQUIRED` | антибот на клиенте / нет `visitorData` | сменить клиент, затем понятная ошибка |
| 403/410 | истёк `expire` ссылки | один force-резолв и продолжение того же `optionId`; если формат исчез — `NO_FORMATS`/`UNPLAYABLE`, без подмены качества |
| Чанк медиа падает или висит | сетевой сбой googlevideo или зависание запроса | повтор только текущего чанка: 8 попыток, таймаут 15 с на запрос/чтение тела, backoff 250→1000 мс; принятые чанки, прогресс и потоки сохраняются; после исчерпания — `NETWORK`/`TIMEOUT` с деталями (`offset`/`end`/`attempt`/`phase`/`status`), качество не снижается |
| Строка действий перенеслась | `flex-wrap` + нехватка места | режимы по замеру, запас 12 px |
| Пилюли ниже кнопок | высота захардкожена или блок растянут flex-строкой (stretch) | `syncPillHeight` по замеру, `--broloader-pill-height`, `align-self: flex-start` на `#broloader-actions` |
| Контрол «завис» на 42 % | service worker уснул или пайплайн вкладки не отвечает | состояние в `storage.session`, работа в content script, staged-мост в контексте расширения; сторож 25 с без прогресса → `job.stalled` |
| Очередь не дренируется, контрол вечно «В очереди» | зомби-задача держит единственный слот — её пайплайн умер вместе с прежней страницей | сторож: 60 с молчания → терминальный `INTERRUPTED` + `job.zombie`, очередь дренируется; отмена зомби освобождает слот |
| Вкладка подвисает на длинном 1080p | склейка/кодирование в content script без отдачи цикла | `tick()` после чанка/батча и записи пачки; пачка ≤ 1 МиБ / 256 выборок; замер памяти — `docs/media/mp4-mux.md` |
| Сироты в staging-каталоге OPFS | удаление временного файла упало (отмена, сон SW, ошибка диска) | `pruneStaleStaging` при старте фона; `staging.drop_failed` в журнале |
| Скачанный файл без расширения / UUID вместо имени | OPFS не хранит MIME, Chromium теряет `filename` | `staging.finish({ mimeType })` оборачивает файл; слушатель `onDeterminingFilename` — `docs/troubleshooting.md` §2 |
| Медиа-запрос к вкладке падает NO_RECEIVER в Chrome (legacy-мост) | offscreen-документ поддерживает только `runtime`, `tabs` там нет | основной пайплайн исполняется в content script и тянет медиа напрямую; совместимый `MEDIA_*` мост ретранслирует запрос фоном (`MEDIA_RELAY`), транспорт — по `canSendToTab` |
| Firefox: `Access denied for URL blob:https://www.youtube.com/…` | downloads API не читает page-origin blob | сохранять через extension-origin OPFS staged host (offscreen в Chrome / background page в Firefox), ADR-19 |
| Firefox: `QuotaExceededError` ~1,67 ГБ или RSS ~10 ГиБ на 2,5 ГиБ | профиль на tmpfs (квота выводится из диска); без flush writable копит поток в памяти | `BROLOADER_TMP` на реальном диске (квота 10 ГиБ, 2,5 ГиБ пишутся); `staging.js` сбрасывает OPFS каждые 32 МиБ; Firefox шлёт бинарные 1 МиБ чанки, Chrome — base64 |
| Перезагрузка/SPA/закрытие вкладки во время задачи | page-side пайплайн умирает вместе со страницей | `pagehide`/`yt-navigate-start` шлют `PIPELINE_FAILED(CANCELLED)` + `STAGED_CANCEL`; tab guards `onRemoved`/`onUpdated` завершают задачу как `INTERRUPTED` (очередь этой вкладки дропается, `saving` живёт), слот освобождается и очередь дренируется; 60 с `job.zombie` — страховка |
| «Permission denied … "constructor"» на первом чанке в Firefox | буфер из `response.arrayBuffer()` — Xray-вид чужого realm; species-методы (`subarray`, spread) читают `.constructor` | только индексный доступ: `bufferToBase64` / `toBuffer` (`shared/base64.js`, `shared/fetch-file.js`) |
| Расхождение A/V после склейки | разные `timescale`/`edit list` | mp4box faststart + `ffprobe`; сбой — явная ошибка, без тихого понижения качества |
| `browser is not defined` | namespace | `shared/platform.js` |
| Firefox не видит фон | указан только `service_worker` | дублировать `scripts` |
| `manifest.json` не в корне zip | неверная упаковка | `tools/package.mjs` (сортировка записей, корень — `dist/<browser>/`) |
| Log-строки остались в release | алиас ищется по пути модуля, а не по сигнатуре импорта | `RELEASE_ALIASES` в `build.mjs` + `verify:release` |
| Diag-ключи в release-локалях | `i18n.js` вшивает `_locales` в бандлы | `releaseLocalesPlugin` режет и вшитые таблицы (`filterDiagnosticKeys`) |
| QR не декодируется | внешний сервис или искажённый масштаб | только локальные `assets/qr/*.svg`, перегенерация `npm run qr` |
| Workflow «Version check» падает | тег ≠ `package.json` | версия и тег ставит только `/release`/`/release_patch` |
| Иконки «поплыли» | правка `icons/` руками | источник — `assets/logo/b5.png`, перегенерация `npm run icons` |

---

## 14. Коммиты

`.gitignore` покрывает `node_modules/`, `dist/`, `.playwright-mcp/`, `*.log`, `.DS_Store` — до и после всего остального.

### 14.1 Когда коммитить

- После каждой завершённой задачи из `TASKS.md` — обязательно.
- После каждой логически законченной правки; не копить работу «на потом».
- Один коммит = одно изменение. Не смешивать фичу, рефакторинг и документацию в одном коммите.
- Коммит делается только из зелёного состояния: `npm run build`, `npm run test`, `npm run lint:firefox` (если менялся манифест/фон), `npm run verify:release` (если менялся журнал, диагностика или сборка), `grep -rn "innerHTML\|eval(" dist` — пусто.
- Если правка экспериментальная и ломает сборку — ветка `wip/<тема>`, в `main` такое не попадает.

### 14.2 Формат сообщения

Conventional Commits: тип на английском, описание на русском, императив, заголовок ≤ 72 символов, без точки в конце.
Записи в `CHANGELOG.md` — на английском (см. §3.1), даже если коммит и документация на русском.

```
<тип>(<область>): <что сделано>

<зачем это нужно, если не очевидно>
TASKS: <T8.1>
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
| `ci` | workflow и релизный пайплайн |
| `chore` | мелочи, не влияющие на продукт; `chore(release)` — коммит самой релизной команды |
| `revert` | откат предыдущего коммита |

Области: `ui`, `bg`, `mux`, `mp3`, `net`, `build`, `docs`, `firefox`, `sites`, `release`.

### 14.3 Что не коммитить

`node_modules/`, `dist/`, `.playwright-mcp/`, `*.log`, `.DS_Store`, временные файлы, личные пути, ключи и токены. Скриншоты и тестовые артефакты **не коммитятся**: живут в `dist/screenshots/` (покрывается `dist/`).

### 14.4 Дисциплина

- Перед коммитом: `git status`, затем `git diff --staged` глазами — посторонних файлов быть не должно.
- Никаких `--no-verify`, `--amend` по чужим коммитам, `reset --hard` и force-push.
- `git push` — только по явной просьбе пользователя (или из `/release`/`/release_patch`).
- Теги: аннотированный, имя `v<версия>` = версия из `package.json`. Ставит тег, делает `chore(release): vX.Y.Z` и push **только** `/release` или `/release_patch`; вручную — запрет.
- Атрибуция ИИ (`Co-authored-by`) не добавляется, если пользователь не попросил.
- После коммита задачи отметить `[x]` в `TASKS.md` (с датой/хешем при желании) — в тот же коммит или отдельным `docs`-коммитом.

---

## 15. Область использования

Расширение личное и не публикуется в магазины: ни Chrome Web Store, ни AMO, ни self-hosted обновления. При этом **релизы существуют** — по тегу GitHub Actions публикует GitHub Release с zip-архивами для Brave/Chrome и Firefox; установка — из распакованного архива (unpacked / Load Temporary Add-on). Магазинные требования (скриншоты, политики, privacy policy) в объём работ не входят; `data_collection_permissions` указывается исключительно потому, что этого требует загрузка в Firefox.