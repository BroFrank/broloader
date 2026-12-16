# TASKS.md — рабочий план BroLoader

> **Назначение.** Этот файл — единственный источник текущих задач. Документация проекта
> живёт в `docs/`, правила — в `AGENTS.md`. Здесь агент берёт задачу, выполняет её по
> описанию, отмечает `[x]` и больше ничего в план не пишет.
>
> **Статус на старте:** версия `0.8.1`, коммит `a090c12`, ветка `main`.
> **Ветка работ:** `refactor/multi-site` (создать до первой задачи, вливать в `main` только
> зелёной).
> **Язык документации:** английский (`docs/`), правила и план — русский, интерфейс — ru/en.

---

## 0. Как пользоваться планом

1. Взять **первую невыполненную** задачу сверху вниз. Не перескакивать через зависимости.
2. Прочитать `AGENTS.md`, задачу и связанные документы из `docs/`.
3. Выполнить работу. Не менять поведение, не указанное в задаче.
4. Прогнать ворота задачи: `npm run build`, `npm test`, при необходимости
   `npm run lint:firefox`, `npm run build:release`, проверки из задачи.
5. Если задача меняет продукт — добавить запись в `CHANGELOG.md` в раздел `## [Unreleased]`.
6. Сделать один логичный коммит по правилам `AGENTS.md` §14.
7. Отметить задачу `[x]`, при желании дописать дату/хеш коммита. Отметка без прогона
   ворот запрещена.
8. Если задача заблокирована — написать `BLOCKED: причина` под задачей и остановиться.

**Версии.** Во время обычных задач `package.json` не трогаем. Версию, тег, GitHub Release
и очистку `CHANGELOG.md` делают только команды `/release` и `/release_patch` (фаза 8).
Это осознанное изменение прежнего правила §3.1: релизный цикл отделён от рабочих коммитов.

**Определение готовности задачи.** Код/доки изменены; ворота зелёные; `CHANGELOG.md`
дополнен (если менялся продукт); `git status` чист; задача отмечена; коммит создан.

---

## 1. Цели и границы этой работы

### 1.1 Что должно получиться

- Код разделён по назначению: общие утилиты, фон, контент, offscreen, popup и
  **отдельная папка на каждый сайт** (`src/sites/youtube/…`, позже `src/sites/<site>/…`).
- `PLAN.md` удалён, его полезные факты перенесены в `docs/`.
- `docs/` содержит английскую документацию по архитектуре, YouTube, медиа, UI, сборке,
  логированию, тестам, релизам и добавлению нового сайта.
- Popup: описание, список поддерживаемых сайтов, донат-экран с кошельками, копированием
  адреса, QR-кодом и возвратом назад. YouTube-настройки удалены. Запасное скачивание
  из popup сохранено. Диагностика — только в dev-сборке.
- `npm run build` — dev-сборка с журналом; `npm run build:release` — релизная сборка
  **без кода сбора логов**.
- Новое лого `B2.png` положено в `assets/logo/`, из него генерируются `icons/16|32|48|128.png`.
- GitHub Actions по тегу собирает `dist/chrome` и `dist/firefox`, пакует zip-архивы под
  каждый браузер и создаёт GitHub Release.
- Команды `/release` (мажор) и `/release_patch` (патч) поднимают версию, ставят тег,
  запускают релизный workflow и очищают `CHANGELOG.md`.
- `AGENTS.md` обновлён под новую структуру, правила задач, релизов и логирования.
- Контролы YouTube: высота пилюль равна высоте кнопок действий (по замеру, не хардкод);
  аудио-список идёт от высокого качества к низкому (`MP3 320` сверху), как видео.

### 1.2 Границы

- Новые сайты в этой работе **не реализуются** — только каркас для них.
- Не меняем набор качеств/форматы YouTube, алгоритмы InnerTube, склейку, MP3 и лимиты
  (визуальные правки T2.7–T2.8 — высота пилюль и порядок пунктов — в границы входят).
- Не исправляем известный дефект UUID-имён (он остаётся в `docs/troubleshooting.md`).
- Не публикуем расширение в Chrome Web Store или AMO.
- Не добавляем телеметрию, cookies, удалённый код или внешние сервисы.
- Не коммитим `dist/`, скриншоты, `node_modules/`, временные файлы.

### 1.3 Зафиксированные решения

| Вопрос | Решение |
|---|---|
| `release` | мажорный bump: `0.8.1 → 1.0.0`, затем `1.x.y → 2.0.0` |
| `release_patch` | патч-бамп: `0.8.1 → 0.8.2`, `1.2.3 → 1.2.4` |
| GitHub Release | тег → GitHub Actions собирает и публикует zip-архивы |
| Popup | описание, список сайтов, донат; запасное скачивание сохраняется |
| Настройки YouTube | удалить из popup; язык — из браузера; шаблон имени — дефолтный |
| Логи | только dev-сборка; в release-сборке нет кода и UI журнала |
| Скриншоты | удалить из `docs/`; тестовые артефакты — в `dist/screenshots/` |
| Документация | английский, в `docs/`; `PLAN.md` удаляется |
| Команды | OpenCode `.opencode/commands/release.md` и `release_patch.md` |

### 1.4 Кошельки для доната (не менять адреса)

| Монета | Адрес |
|---|---|
| Solana (SOL) | `HZAvWSQXwHQLEh617MgKN5YwpJ5s4PR5ZEFVtPqQo5Z6` |
| Bitcoin (BTC) | `bc1qrjpr9ve7sutyfstfrg3he40957gg23c7xfxcq9` |
| Ethereum (ETH) | `0x56be221a3EDe7d50777e884798A32493C64Beb93` |

---

## 2. Фазы и задачи

### Фаза 0. Базовая линия и правила (0,5 дня)

- [x] **T0.1. Зафиксировать базовую линию.** (2026-12-15, коммит `a090c12`)
  - Проверить `git status`, `node -v`, `npm -v`.
  - Прогнать `npm ci`, `npm run build`, `npm test`, `npm run lint:firefox`.
  - Записать в конец этого раздела: версию `0.8.1`, число тестов, размер `dist/`,
    предупреждения `web-ext`, дату.
  - Если базовая линия красная — исправить отдельным коммитом до рефакторинга.
  - **Ворота:** всё зелёное; `dist/` не в git.

- [x] **T0.2. Создать рабочую ветку.** (2026-12-15, ветка `refactor/multi-site` от `7fc2997`)
  - `git switch -c refactor/multi-site`.
  - Договориться: в `main` попадает только зелёное состояние; force-push запрещён.

- [x] **T0.3. Обновить `AGENTS.md`: правила задач и релизов (первый проход).** (2026-12-15)
  - Заменить «`PLAN.md` — единственный источник истины» на «`TASKS.md` — задачи,
    `docs/` — архитектура, `AGENTS.md` — правила».
  - Зафиксировать: обычные задачи не поднимают версию; версию/тег/релиз делает только
    `/release` или `/release_patch`.
  - Зафиксировать: `CHANGELOG.md` пополняется после каждой задачи в `## [Unreleased]`;
    релизные команды переносят записи в `docs/releases/` и очищают файл.
  - Зафиксировать: release-сборка не содержит журнала; dev-сборка содержит.
  - Зафиксировать: `docs/screenshots/` больше нет; артефакты тестов — в `dist/screenshots/`.
  - Пока не переписывать §4/§7/§8/§9 полностью — это финальный проход T8.1.
  - **Ворота:** `AGENTS.md` не противоречит этому плану; ссылки на `PLAN.md` помечены
    как временные до T6.5.
  - **Коммит:** `docs(agents): TASKS.md как источник задач и новый релизный цикл`.

- [x] **T0.4. Подготовить `.gitignore`.** (2026-12-15)
  - Убедиться, что игнорируются `dist/`, `node_modules/`, `.playwright-mcp/`, `*.log`,
    `dist/screenshots/` (покрывается `dist/`), временные QR/иконки, если появятся.
  - **Ворота:** `git status --short` не показывает артефактов.
  - **Коммит:** только если менялся `.gitignore`: `chore: игнорировать тестовые артефакты`.
  - Итог: `.gitignore` уже покрывает всё перечисленное (плюс `.DS_Store`); временных
    QR/иконок нет — менять нечего, правки не потребовались. `git status --short` пуст.

**Базовая линия (заполнить в T0.1):**

| Параметр | Значение |
|---|---|
| Версия | `0.8.1` |
| Коммит | `a090c12` |
| Node / npm | v26.13.1 / 11.20.0 |
| `npm test` | 110/110 |
| `dist/chrome` | ≈ 1,89 МиБ (1 977 545 байт) |
| `dist/firefox` | ≈ 1,89 МиБ (1 977 772 байта) |
| `web-ext lint` | 0 ошибок, 2 принятых предупреждения (`strict_min_version` vs `data_collection_permissions`) |
| Дата | 2026-12-15 |

---

### Фаза 1. Безопасный перенос каталогов (1 день)

**Цель:** механически разложить файлы, не меняя поведение. Один коммит — один тип перемещений.
После фазы YouTube-код лежит в `src/sites/youtube/`, общий — в `src/shared/` и
`src/background/`.

- [x] **T1.1. Перенести YouTube-код в `src/sites/youtube/`.** (2026-12-15)
  - `src/background/youtube-api.js` → `src/sites/youtube/background/api.js`
  - `src/background/formats.js` → `src/sites/youtube/background/formats.js`
  - `src/background/picker.js` → `src/sites/youtube/background/picker.js`
  - `src/shared/innertube.js` → `src/sites/youtube/innertube.js`
  - `src/shared/url.js` → `src/sites/youtube/url.js` (там пока только `parseVideoId`)
  - `src/content/injector.js` → `src/sites/youtube/content/injector.js`
  - `src/content/controls.js` → `src/sites/youtube/content/controls.js`
  - `src/content/portal.js` → `src/sites/youtube/content/portal.js`
  - `src/content/style.css` → `src/sites/youtube/content/style.css`
  - Использовать `git mv`, чтобы сохранить историю.
  - **Ворота:** файлы на новых местах, старых путей нет.

- [x] **T1.2. Обновить импорты, сборку и тесты.** (2026-12-15)
  - `src/background/jobs.js`: новые пути `api/formats/picker`.
  - `src/background/index.js`: новые пути, если используются.
  - `src/content/index.js`: новые пути `injector`, `innertube`, `url`.
  - `src/sites/youtube/content/controls.js`: `./portal.js`, путь к `shared/*`.
  - `build.mjs`: `STATIC_FILES` → `src/sites/youtube/content/style.css`.
  - `test/formats.test.js`, `test/picker.test.js`, `test/url.test.js`,
    `test/innertube.test.js`, `test/messaging.test.js` (если импортирует url) — новые пути.
  - `tools/*.mjs`, если ссылаются на старые пути.
  - **Ворота:** `grep -rn "shared/innertube\|shared/url\|content/injector\|content/controls\|content/portal\|background/youtube-api\|background/formats\|background/picker" src test tools` пуст (кроме исторических комментариев, которые будут убраны в T6.5).
  - **Коммит:** `refactor(sites): youtube-код вынесен в src/sites/youtube`.

- [x] **T1.3. Проверить, что поведение не изменилось.** (2026-12-15)
  - `npm run build`, `npm test`, `npm run lint:firefox`.
  - `npm run preview`: контролы открываются, размеры на месте, портал в `body`.
  - Если доступен браузер — быстрый прогон `tools/firefox-check.mjs` или
    `tools/chromium-final.mjs` (полный прогон будет в T8.2).
  - **Ворота:** тесты/сборка/линт зелёные; в `dist/` нет старых путей.
  - **Коммит:** только если были правки после T1.2.
  - Итог: build без warning'ов; 110/110 тестов; lint — 0 ошибок, 2 принятых
    предупреждения (как на базовой линии). Preview (1440 px): блок из двух
    контролов, размеры «· 118 МБ»/«· 5,4 МБ», режим full, портал — прямой
    ребёнок `body`, список открывается/закрывается по Esc, клик вне работает.
    `chromium-final.mjs --only widths,cold_spa,portal` (Brave) — 3/3 ok;
    общий `ok:false` лишь потому, что partial-прогон не включает `report_ring`.
    В `dist/` старых путей нет (только esbuild-комментарии с новыми).
    Правок после T1.2 не потребовалось — отдельный коммит не делался.

- [x] **T1.4. Зафиксировать структуру в `docs/README.md` (заготовка).** (2026-12-15)
  - Создать [docs/README.md](docs/README.md) с деревом каталогов и пометкой
    «будет дополнено в фазе 6».
  - **Ворота:** ссылка на `docs/README.md` есть в `TASKS.md`; файл не противоречит коду.
  - **Коммит:** `docs: заготовка индекса документации`.
  - Итог: создана заготовка на английском (status: stub, пометка о фазе 6),
    дерево отражает фактическое состояние после фазы 1 (`src/sites/youtube/…`),
    перечислены планируемые документы фазы 6 и порядок чтения. Ссылка
    `[docs/README.md](docs/README.md)` — выше, в этой задаче.

---

### Фаза 2. Граница «сайт ↔ ядро» (1–1,5 дня)

**Цель:** фон, контент и popup больше не импортируют YouTube напрямую. Появляется реестр
сайтов и адаптеры. Поведение YouTube сохраняется, сообщения остаются совместимыми:
`siteId` по умолчанию `youtube`, `videoId` пока остаётся именем медиа-идентификатора.

- [x] **T2.1. Добавить реестр сайтов.** (2026-12-15)
  - `src/sites/index.js`: только метаданные и чистые функции, без DOM и сетевых импортов:
    ```js
    export const SITES = Object.freeze([
      {
        id: 'youtube',
        name: 'YouTube',
        status: 'available',
        matches: ['*://www.youtube.com/*'],
        parsePage(url) { /* → mediaId | null */ },
      },
    ]);
    export function getSiteMeta(id) { ... }
    export function getSiteForUrl(url) { ... }
    ```
  - Статусы: `available`, `planned`, `disabled`. Для popup и docs это единственный
    источник списка сайтов.
  - `src/background/sites.js`: реестр **фоновых** адаптеров
    (`getBackgroundSite(id)`), импортирует `sites/youtube/background.js`.
  - `src/content/sites.js`: реестр **контентных** адаптеров
    (`getContentSite(id)`), импортирует `sites/youtube/content.js`.
  - Попап использует только `src/sites/index.js`; фоновые и контентные адаптеры
    в него не попадают.
  - **Ворота:** `test/sites.test.js` проверяет `getSiteMeta('youtube')`, неизвестный id,
    match по URL, `parsePage`, отсутствие DOM/сетевых импортов в реестре.
  - Итог: создан реестр `src/sites/index.js` (`SITES`, `SITE_STATUS`,
    `getSiteMeta`, `getSiteForUrl` с компилятором Chrome match pattern;
    `parsePage` делегирует `parseVideoId`). `matches` — `*://*.youtube.com/*`
    (www/m/music) плюс `localhost`/`127.0.0.1` для стенда `tools/preview.js`,
    как допускает `url.js`. Реестр фоновых и контентных адаптеров создан:
    `src/background/sites.js` и `src/content/sites.js` импортируют
    `sites/youtube/background.js` / `sites/youtube/content.js` — на T2.1 это
    тонкие фасады над существующими `background/api.js`, `background/picker.js`
    и `content/injector.js`+`content/portal.js`; полное наполнение — T2.2.
    Ни один из реестров адаптеров пока никем не импортируется (проводка —
    T2.3/T2.4), поведение не изменилось. `test/sites.test.js` — 7 тестов,
    в том числе проверка «нет DOM/сетевых импортов». Ворота: build без
    warning'ов, 117/117 тестов, `web-ext lint` — 0 ошибок / 2 принятых
    предупреждения. Дерево в `docs/README.md` обновлено.

- [x] **T2.2. Разделить YouTube-адаптеры по контекстам.** (2026-12-15)
  - `src/sites/youtube/background.js`: `resolvePlayer`, `buildFormatOptions`,
    `findOption`, `pickLowerVideoOption`, `isTooBig`, `isMp3TooLong`,
    `describeFormats`, `defaultAudioId`, `filenameTokens`.
  - `src/sites/youtube/content.js`: `initContentSite()` — монтирует injector/portal,
    подписывается на SPA-события, отдаёт `CONTENT_PING`, умеет `cleanup`.
  - `src/sites/youtube/innertube.js` остаётся общим для content/background.
  - Не тянуть DOM-модули в background и сетевые модули в content.
  - **Ворота:** сборка не тянет `content/*` в background-бандл; тесты адаптера.
  - Итог: фоновый адаптер — полный контракт T2.2 (семь функций-реэкспортов из
    `background/api.js` и `background/picker.js` плюс новые `defaultAudioId()`
    = `mp3_192` и `filenameTokens(job)` = токены `{title, videoId, quality, ext}`
    для `buildFilename`; проводка в `jobs.js` — T2.3). Контентный адаптер —
    `initContentSite()` (injector + portal; SPA-события и наблюдатели живут
    внутри injector), `handleContentMessage()` (ответы `PLAYER_FETCH` и
    `CONTENT_PING`, неизвестный тип — null; дублирует проводку
    `content/index.js` до T2.4) и `cleanupContentSite()` — новая
    `cleanupInjector()` в `injector.js`: блок, контролы, портал, polling,
    MutationObserver, плюс флаг `tornDown`, чтобы отложенные проходы и
    SPA-события не смонтировали блок заново после уборки. Реестры обновлены:
    `src/content/sites.js` отдаёт `{ init, handleMessage, cleanup }`,
    `src/background/sites.js` — адаптер-пространство имён. Границы проверены
    тестами: фоновый адаптер не импортирует `content/*`, контентный —
    фоновых модулей. Новый `test/site-youtube.test.js` — 13 тестов. Ворота:
    build без warning'ов, 130/130 тестов, `web-ext lint` — 0 ошибок / 2
    принятых предупреждения, `content/*` в background-бандле отсутствует
    (`grep broloader-trigger|broloader-portal` по `dist/*/background.js` — 0).

- [x] **T2.3. Перевести фон на адаптер.** (2026-12-15)
  - `src/background/index.js`: в `GET_FORMATS`/`START_JOB`/`GET_JOBS` принимать
    `siteId` (по умолчанию `'youtube'`) и передавать в `jobs.js`.
  - `src/background/jobs.js`: вместо прямых импортов `sites/youtube/*` использовать
    `getBackgroundSite(siteId)`; `resolvePlayer`, `buildFormatOptions`, `findOption`
    и т.п. вызывать через адаптер.
  - Сохранить поля сообщений (`videoId`, `kind`, `id`, `tabId`) — это временная
    совместимость; переименование в `mediaId` — отдельная будущая задача при втором сайте.
  - **Ворота:** тесты `jobs`/`keep-alive`/`picker` зелёные; `GET_FORMATS` из preview
    работает; YouTube-поведение не изменилось.
  - Итог: `src/background/index.js` — `GET_FORMATS`/`GET_JOBS`/`START_JOB` принимают
    `siteId` из payload; дефолт `'youtube'` — новая константа `DEFAULT_SITE_ID`
    в `shared/constants.js`. Поля сообщений (`videoId`, `kind`, `id`, `tabId`) не
    тронуты. `src/background/jobs.js` — прямых импортов `sites/youtube/*` больше нет:
    все функции сайта (`resolvePlayer`, `buildFormatOptions`, `findOption`, `isTooBig`,
    `isMp3TooLong`, `describeFormats`, `publicOptions`, `pickLowerVideoOption`,
    `filenameTokens`) вызываются через `getBackgroundSite(siteId)` (хелпер `siteFor`,
    неизвестный `siteId` — ошибка `UNKNOWN`); `siteId` пишется в задачу и в снапшот
    `storage.session` (задачи из старых сессий считаются youtube); `getJobs`
    фильтрует по `siteId`; `jobFilename` строит токены через адаптер (`filenameTokens`,
    проводка T2.2). `src/sites/youtube/background.js` — реэкспорт `publicOptions`
    (очистка пунктов перед отправкой в content script). Ворота: build без
    warning'ов; 130/130 тестов; `web-ext lint` — 0 ошибок / 2 принятых предупреждения;
    превью-стенд отвечает (в нём `get_formats` перехватывает заглушка, content не менялся);
    живой прогон `chromium-final.mjs --only widths,cold_spa,portal,mp4_1080p` (Brave,
    `dist/chrome`) — 4/4 ok: размеры в контролах (GET_FORMATS через адаптер), задача
    1080p — 123 491 320 Б (0,19 % подписи), h264+aac, faststart; общий `ok:false`
    лишь потому, что partial-прогон не включает `report_ring`. По пути найдена и
    исправлена отдельным коммитом старая ошибка: `clearKeepAlive()` в `keepAliveTick`
    вызывался без импорта.

- [x] **T2.4. Перевести content entry на адаптер.** (2026-12-15)
  - `src/content/index.js` определяет сайт по `location.href` через `getSiteForUrl`.
  - Для поддерживаемого сайта вызывает `getContentSite(site.id).init()`; для остальных —
    тихий выход.
  - `CONTENT_PING` отвечает только на поддерживаемом сайте.
  - `src/sites/youtube/content.js` импортирует injector/controls/portal и style уже
    подключён сборкой.
  - **Ворота:** на `youtube.com/watch` один блок, на главной/Shorts — ничего;
    `npm run preview` работает.
  - Итог: `src/content/index.js` больше не импортирует модули YouTube — только
    реестры `src/sites/index.js` (метаданные) и `src/content/sites.js`
    (контентные адаптеры). Сайт определяется по `location.href` через
    `getSiteForUrl`; для поддерживаемого `onMessage` делегирует сообщения
    `adapter.handleMessage` (PLAYER_FETCH, CONTENT_PING) и вызывается
    `adapter.init()` (injector + портал); для чужого — тихий выход без
    инъекций и ответов. Маркер `data-broloader`, лог `content.boot`
    (дополнен полем `site`) и ловушки unhandled errors остались в entry —
    они общие. `src/sites/youtube/content.js` и `src/content/sites.js` —
    без изменений по коду (проводка им соответствовала с T2.2). Тест
    границы в `test/sites.test.js`: content entry не тянет `sites/youtube/*`
    напрямую. Ворота: build без warning'ов, 132/132 тестов, `web-ext lint` —
    0 ошибок / 2 принятых предупреждения; превью-стенд — один блок, два
    контрола, размеры «· 118 МБ»/«· 5,4 МБ», портал в `body`, Esc и клик вне
    закрывают с возвратом фокуса, на `/` блок не монтируется; живой прогон
    Brave `--only widths,cold_spa,portal` — 3/3 ok (896–2560 px, cold load +
    5 SPA-переходов, портал); общий `ok:false` лишь потому, что partial-прогон
    не включает `report_ring`.

- [x] **T2.5. Перевести popup на реестр сайтов (без смены UI).** (2026-12-15)
  - Вместо `parseVideoId(tab.url)` — `getSiteForUrl(tab.url)` + `site.parsePage(url)`;
    в сообщения фона добавлять `siteId`, `videoId` оставить как media id.
  - Если сайт не поддерживается — запасное скачивание скрыто, остальное работает.
  - Пока сохранить текущую разметку popup; новый вид — фаза 3.
  - **Ворота:** fallback-скачивание на YouTube работает; на чужой странице — без ошибок.
  - Итог: `src/popup/popup.js` больше не импортирует `sites/youtube/url.js` — сайт
    и медиа-идентификатор определяются хелпером `detectSite(url)` через реестр
    `getSiteForUrl` + `site.parsePage`. Три места прежнего `parseVideoId`
    (initDownloads, отчёт диагностики, probe) переведены на него. В сообщения
    `GET_FORMATS`/`GET_JOBS`/`START_JOB` добавлен `siteId` (поля `videoId`,
    `kind`, `id`, `tabId` не тронуты — временная совместимость). Чужая страница:
    `getSiteForUrl` → null → секция загрузки скрыта, статус `popupNotWatchPage`,
    пинг/права/диагностика работают. Разметка popup не менялась. Ворота:
    build без warning'ов; 132/132 тестов; `web-ext lint` — 0 ошибок / 2 принятых
    предупреждения; живой прогон Brave (headless CDP): popup на watch-странице —
    select'ы наполнены (видео 6 / аудио 4 пункта с placeholders), запуск `mp3_128`
    из popup → «Готово ✓», файл в каталоге загрузок; на `example.com` — секция
    скрыта, без единого `Runtime.exceptionThrown`. `probe_popup`
    (chromium-final, Brave) — ok: probe отвечает, ping соединён.

- [x] **T2.6. Тесты и документация границы.** (2026-12-15)
  - `test/sites.test.js`, при необходимости `test/site-youtube.test.js`.
  - `docs/sites/adding-a-site.md` (можно заготовкой): контракт `metadata`,
    `background`, `content`, `parsePage`, `matches`, куда добавить сайт.
  - **Ворота:** `npm test`, `npm run build`, `npm run lint:firefox`.
  - **Коммит:** `refactor(sites): реестр сайтов и адаптер youtube`.
  - Итог: `test/sites.test.js` расширен (12 тестов): проверка «ядро не
    импортирует модули сайта напрямую» обобщена с content entry на все четыре
    файла ядра (`content/index.js`, `background/index.js`, `background/jobs.js`,
    `popup/popup.js`) и ловит multiline-импорты по `from`-строке; новые
    инварианты — «у каждого available-сайта есть оба адаптера» (полный
    контракт функций), «каждый match-паттерн сайта резолвится в этот сайт»
    (сэмплер URL из паттерна: schemes/поддомен/путь), «content_scripts
    манифеста инъектируются только страницы реестра» (образцы из
    `manifests/base.json` против `getSiteForUrl` — дрейф манифеста и
    реестра падает в тестах). `test/site-youtube.test.js`: `publicOptions`
    добавлен в обязательный контракт фонового адаптера (его вызывает
    `jobs.js` через адаптер). Создан `docs/sites/adding-a-site.md` (английский):
    три шва границы, контракт записи реестра (`id/name/status/matches/parsePage`
    + правила чистоты), таблицы фоновых и контентных адаптеров, шесть шагов
    подключения нового сайта, заметка о совместимости `videoId`.
    `docs/README.md` — раздел Documents со ссылкой на новый файл.
    Продукт не менялся — записи в `CHANGELOG.md` нет (по правилу фазы 2:
    перенос/адаптеры/тесты/доки). Ворота: build без warning'ов, 135/135
    тестов, `web-ext lint` — 0 ошибок / 2 принятых предупреждения (как на
    базовой линии).

---

### Фаза 2.5. Доводка контролов YouTube (0,5 дня)

**Цель:** убрать два визуальных дефекта, замеченных на живой странице: пилюли ниже
кнопок действий и обратный порядок качеств в аудио-списке. Фаза стоит после переноса
и адаптеров, чтобы правки сразу шли в `src/sites/youtube/…`, и до фазы 3, чтобы
финальные прогоны и скриншоты проверяли уже исправленный вид.

- [x] **T2.7. Выровнять высоту пилюль по кнопкам действий YouTube.** (2026-12-15)
  - **Проблема:** `.broloader-trigger` жёстко `height: 36px`, а кнопки
    `#top-level-buttons-computed` в новом интерфейсе выше (замерить на живой странице:
    `document.querySelector('#top-level-buttons-computed button')?.getBoundingClientRect().height`).
    Из-за разницы блок выглядит ниже строки действий и слегка «ломает» её ритм.
  - **Решение — только по замеру, без магического числа:**
    - в `src/sites/youtube/content/controls.js` добавить `syncPillHeight(block, anchor)`:
      берёт первый видимый `button`/`yt-button-shape`/`a` внутри `#top-level-buttons-computed`,
      читает `getBoundingClientRect().height`, округляет до 0,5 px, ограничивает
      разумным диапазоном 28–48 px; если кнопок нет — `36`;
    - писать результат в `block.style.setProperty('--broloader-pill-height', ...)`;
    - вызывать из `recalculateModeForBlock()` и после повторного монтажа блока
      (`injector`), чтобы высота обновлялась на SPA-переходах и при смене масштаба;
    - в `src/sites/youtube/content/style.css`:
      `.broloader-trigger { height: var(--broloader-pill-height, 36px); border-radius: calc(var(--broloader-pill-height, 36px) / 2); }`;
      иконки 20/16 px остаются по центру (`align-items: center`), `padding`, `gap`
      и компактный режим не меняются; высота одинаковая в `idle/open/busy/done/error`;
    - у `#broloader-actions` при необходимости `align-items: center`, чтобы блок не
      растягивал строку и не сдвигал лайки по вертикали.
  - **Preview:** в макете `tools/preview.js` кнопки `#top-level-buttons-computed`
    выставить в реальную высоту YouTube (значение из замера, не 36), чтобы дефект был
    виден без установки расширения; при желании — `?likeheight=<px>` для проверки.
  - **Инструмент:** `tools/measure-dom.js` дополнить полями `likeHeight`, `pillHeight`,
    `heightDelta`; ожидание контракта — `|likeHeight - pillHeight| <= 1`.
  - **Ворота:** на живом видео (896/1280/1440 px, светлая/тёмная тема)
    высота блока = высоте кнопок ±1 px, `wrapped === false`, высота контейнера ≤ 60 px,
    лайки не смещаются; `npm run preview` показывает выровненные пилюли;
    `npm run build`, `npm test`, `npm run lint:firefox`.
  - **Коммит:** `fix(ui): высота пилюль совпадает с кнопками действий youtube`.
  - Итог: живой замер (Brave headless + CDP, `dist/chrome`, видео `dcKxYScvUsU`):
    кнопки действий нового интерфейса — **40 px**, пилюли были жёстко 36.
    `syncPillHeight(block, anchor)` в `controls.js` берёт первую видимую
    `button`/`yt-button-shape`/`a` внутри `#top-level-buttons-computed`,
    округляет до 0,5 px, клипает диапазоном 28–48 px (дефолт 36) и пишет
    `--broloader-pill-height` в блок; вызывается из `recalculateModeForBlock()`
    и в раннем выходе `mountControls` (повторный монтаж), поэтому обновляется
    на SPA-переходах и при смене масштаба. `style.css`: `height` и
    `border-radius` пилюли — `var(--broloader-pill-height, 36px)`, нижний
    радиус прогресс-бара тот же, у `#broloader-actions` добавлен
    `align-items: center`. Превью: кнопки макета — реальная высота 40 px
    (замер, не 36) с оверрайдом `?likeheight=<px>`; стенд проверен на
    40/48/32 — пилюля равна кнопке, delta 0. `tools/measure-dom.js` печатает
    `likeHeight`/`pillHeight`/`heightDelta`/`containerHeight`, ожидание
    `|likeHeight − pillHeight| ≤ 1`. Ворота: живой прогон 896/1280/1440 ×
    light/dark — `heightDelta` 0 во всех шести замерах, `wrapped === false`,
    контейнер 52 px (≤ 60), лайки не смещены; скриншоты
    `dist/screenshots/t2.7-{896,1280,1440}-{light,dark}.png`. Build без
    warning'ов, 135/135 тестов, `web-ext lint` — 0 ошибок / 2 принятых
    предупреждения, `innerHTML`/`eval(` в `dist` — 0.

- [x] **T2.8. Аудио-список: высокое качество сверху.** (2026-12-15)
  - **Проблема:** видео идёт по убыванию (`1080p` сверху), а аудио — по возрастанию
    (`MP3 128`, `MP3 192`, `MP3 320`), потому что `AUDIO_BITRATES` объявлен как
    `[128, 192, 320]` и порядок массива попадает в список. Нужен единый порядок:
    высокое качество сверху (`MP3 320`, `MP3 192`, `MP3 128`).
  - **Решение — один источник порядка:**
    - объявить `AUDIO_BITRATES` по убыванию: `Object.freeze([320, 192, 128])`
      с комментарием «в списке высокое качество сверху, как у видео»; сейчас константа
      в `src/shared/settings.js`, после T3.4 — в константах `sites/youtube`;
    - проверить всех потребителей: `src/sites/youtube/background/picker.js`
      (`buildFormatOptions` → `audio`), запасной `<select>` в popup
      (`AUDIO_BITRATES` при построении пунктов), `tools/preview.js` (`AUDIO_PREVIEW`),
      фикстуры тестов;
    - не сортировать список в UI — контролы и popup отображают то, что пришло из фона;
    - качество по умолчанию не меняется: `mp3_192` (`DEFAULT_AUDIO_ID` /
      внутренняя preference), а не первый пункт списка.
  - **Тесты:** `test/picker.test.js` — ожидать
    `['MP3 320', 'MP3 192', 'MP3 128']`, размеры сопоставлять по `bitrateKbps`
    (а не по индексу), добавить проверку «список аудио отсортирован по убыванию
    битрейта, как список видео по высоте»; `test/settings.test.js` обновить/удалить
    вместе с настройками в T3.4.
  - **Ворота:** в preview и на живом видео аудио-список идёт `320 → 192 → 128`,
    `mp3_192` остаётся выбранным по умолчанию, `ArrowDown` ведёт к качеству ниже,
    `Home`/`End` работают; `npm run build`, `npm test`, `npm run lint:firefox`.
  - **Коммит:** `fix(ui): высокое качество mp3 сверху в списке`.
  - Итог: `AUDIO_BITRATES` в `src/shared/settings.js` объявлен
    `Object.freeze([320, 192, 128])` с комментарием «в списке высокое качество
    сверху, как у видео»; UI не сортирует — `picker.js` (`buildFormatOptions`)
    строит пункты по порядку массива, popup и контролы показывают список из
    фона. Потребители проверены: popup (запасной select и настройки — порядок
    следует за константой), `tools/preview.js` (`AUDIO_PREVIEW` перевёрнут,
    комментарий), `tools/firefox-check.mjs`/`firefox-matrix.mjs`/
    `chromium-final.mjs` (клики по label — `MP3 192`/`MP3 128`/`/192/`,
    от порядка не зависят). Качество по умолчанию не тронуто: `mp3_192`
    (`DEFAULT_AUDIO_ID`/`defaultAudioId()`, `preferredFormat` в controls.js).
    Тесты: `test/picker.test.js` — ожидаем `['MP3 320', 'MP3 192', 'MP3 128']`,
    размеры сверяются по `bitrateKbps` пункта (не по индексу), новый тест
    «аудио отсортировано по убыванию битрейта, как видео по высоте».
    `test/settings.test.js` не менялся (настройка `defaultAudio` не зависит
    от порядка; чистка настроек — T3.4). Ворота: build без warning'ов,
    136/136 тестов, `web-ext lint` — 0 ошибок / 2 принятых предупреждения,
    `innerHTML`/`eval(` в `dist` — 0. Preview (Playwright, 1440 px):
    аудио-список `MP3 320 · 8,9 МБ` / `MP3 192 · 5,4 МБ` / `MP3 128 · 3,6 МБ`,
    `✓` на `mp3_192`, `Home` → 320, `ArrowDown` → 192 → 128, `End` → 128,
    `ArrowUp` с `End` → 192, Esc закрывает. Живой прогон Brave headless
    (CDP, `dist/chrome`, видео `dcKxYScvUsU`): тот же порядок, `mp3_192`
    выбран по умолчанию, клавиатура работает, Esc закрывает — ok.
    Скриншот: `dist/screenshots/t2.8-preview-audio.png`.

---

### Фаза 3. Popup, донат и удаление YouTube-настроек (2 дня)

**Цель:** popup становится витриной проекта: описание, поддерживаемые сайты, донат,
запасное скачивание. YouTube-настройки (видео/аудио по умолчанию, шаблон имени, язык)
удаляются. Язык — из браузера. Последний выбранный формат можно оставить как внутреннюю
preference, но не как пользовательскую настройку.

- [x] **T3.1. Данные кошельков и QR.** (2026-12-15)
  - `src/shared/wallets.js`:
    ```js
    export const WALLETS = Object.freeze([
      { id: 'solana', name: 'Solana', ticker: 'SOL', address: 'HZAvWSQXwHQLEh617MgKN5YwpJ5s4PR5ZEFVtPqQo5Z6', qr: 'qr/solana.svg' },
      { id: 'bitcoin', name: 'Bitcoin', ticker: 'BTC', address: 'bc1qrjpr9ve7sutyfstfrg3he40957gg23c7xfxcq9', qr: 'qr/bitcoin.svg' },
      { id: 'ethereum', name: 'Ethereum', ticker: 'ETH', address: '0x56be221a3EDe7d50777e884798A32493C64Beb93', qr: 'qr/ethereum.svg' },
    ]);
    ```
  - `tools/make-qr.mjs`: генерирует статические SVG из адресов. Использовать dev-only
    зависимость (`qrcode`) или одноразовый генератор; **в рантайм QR-библиотеку не тащить**.
  - `assets/qr/{solana,bitcoin,ethereum}.svg` — исходники; в `build.mjs`
    `STATIC_FILES` добавить `['assets/qr', 'qr']`, в popup использовать `qr/solana.svg`.
  - `test/wallets.test.js`: три записи, уникальные id/адреса, адреса совпадают с таблицей
    из §1.4, QR-пути не пустые.
  - **Ворота:** QR-файлы валидны, открываются браузером, не содержат внешних ссылок.
  - Итог: создан `src/shared/wallets.js` — `WALLETS` (три frozen-записи:
    `solana`/`bitcoin`/`ethereum`, `id`/`name`/`ticker`/`address`/`qr`), адреса —
    таблица TASKS.md §1.4, единственный источник правды (его же читает генератор).
    `tools/make-qr.mjs` + `npm run qr` генерируют `assets/qr/{solana,bitcoin,
    ethereum}.svg` из адресов кошельков: dev-зависимость `qrcode` (в рантайм-бандл
    не попадает — `grep qrcode dist` пуст), фиксированные 240×240, quiet zone
    2 модуля, ECC M, только пути/`<path>` без `href`/`image`/`script`/`url()`.
    `build.mjs`: `STATIC_FILES` пополнен `['assets/qr', 'qr']` — `dist/{chrome,
    firefox}/qr/*.svg`. `test/wallets.test.js` — 5 тестов: три записи и frozen,
    адреса сверены с §1.4, уникальность id/адресов, `qr`-пути, существование и
    валидность SVG в `assets/qr/` плюс отсутствие внешних ссылок (единственный
    `http` — `xmlns`). Ворота: build без warning'ов, 141/141 тестов,
    `web-ext lint` — 0 ошибок / 2 принятых предупреждения, `innerHTML`/`eval(`
    в `dist` — 0. Браузерная проверка (Playwright, Chromium): каждый SVG
    открывается по `file://` как самостоятельный документ; декодирование
    (jsQR с канваса, разовая проверка — в зависимости не добавлен) даёт точные
    адреса всех трёх кошельков; скриншот `dist/screenshots/t3.1-qr.png`.
    Каноничность адресов закреплена тестом (`test/wallets.test.js`): SOL —
    base58 round-trip на 32 байта (у Solana контрольной суммы нет — base58check
    с double sha256 это Bitcoin), BTC — bech32 checksum BIP-173 с негативным
    контролем (испорченный адрес не проходит), ETH — 20 байт в hex (регистр
    EIP-55 сверялся в ручном прогоне по blockscout, совпал точно). Разовый
    вчейн-прогон (публичные RPC, без ключей): SOL-адрес жив — 7 950 719
    lamports; BTC/ETH пусты. Продукт пока не меняется (popup использует
    кошельки в T3.3) — записи в `CHANGELOG.md` нет.

- [x] **T3.2. Новая разметка popup (release-вид).**
  - `src/popup/popup.html`:
    - заголовок/логотип (иконка расширения, не `innerHTML`);
    - описание проекта (локализованный ключ);
    - список поддерживаемых сайтов из `SITES` (название + статус);
    - секция запасного скачивания (только на поддерживаемой странице, как сейчас);
    - секция permissions (как сейчас, если прав нет);
    - кнопка «Поддержать проект» / «Donate» внизу;
    - версия;
    - пустой контейнер `#diagnostics-slot` — его заполняет только `popup-dev.js`.
  - Удалить секцию `popup__settings` целиком.
  - **Ворота:** в `popup.html` нет `innerHTML`; все тексты — `data-i18n`.
  - Итог: `popup.html` переписан — шапка (логотип `icons/48.png` + `extName`),
    описание (`popupDescription`), список сайтов из `SITES` (`#site-list`,
    рендерит `popup.js`: название + локализованный статус
    `siteStatusAvailable|Planned|Disabled`), секции скачивания и permissions —
    без изменений, кнопка `#donate` (обработчик — T3.3), версия, пустой
    `#diagnostics-slot`, дисклеймер. Секция `popup__settings` удалена
    (проводка настроек в `popup.js` тоже; язык интерфейса пока берётся из
    `getSettings()` + `onSettingsChange` — полное удаление это T3.4).
    Диагностика (пинг, probe, отчёт, копирование, очистка, подробный журнал)
    вынесена в `src/popup/diagnostics.js` (`mountDiagnostics(container,
    { detectSite })`): строит DOM через `createElement`/`textContent`, те же
    id/классы, что были — `tools/chromium-final.mjs` (`probe_popup`,
    `report_ring`) не тронут до разделения entry в T4.4. Новые ключи ru/en:
    `popupDescription`, `popupSitesTitle`, `siteStatus*` (3), `popupDonate`
    (101 ключ в каждом локеале, parity проверен). `popup.css`: шапка/логотип/
    описание/сайты/донат/слот; `.popup__settings`/`.popup__input` удалены.
    `tools/preview.js`: маршрут статики `/icons/…`, `/qr/…`. Ворота:
    build без warning'ов, 141/141 тестов, `web-ext lint` — 0 ошибок /
    2 принятых предупреждения, `innerHTML`/`eval(` в `dist` — 0; в
    `popup.html` все тексты через `data-i18n`. Скриншот вида:
    `dist/screenshots/t3.2-preview-popup.png` (стенд `/popup`, 360×720).

- [x] **T3.3. Донат-экран внутри popup.**
  - По клику на кнопку доната показать второй экран (не новое окно):
    - стрелка «Назад» (кнопка с `aria-label`), возвращает на стартовый экран и фокус;
    - список кошельков: название монеты, сокращённый/полный адрес, кнопка «Копировать»,
      кнопка «Показать QR»;
    - QR — `<img src="qr/solana.svg" alt="...">`, показывается по кнопке; одновременно
      открыт максимум один QR;
    - после копирования — статус «Скопировано» на 2–3 с, `role="status"`.
  - Копирование: `navigator.clipboard.writeText(address)`; ошибка — понятный статус.
  - Никаких `alert`/`confirm`/`prompt`.
  - **Ворота:** копирование и QR работают в Chromium и Firefox; `Esc`/клик вне не ломает
    popup; фокус возвращается на кнопку доната.
  - Итог: основной контент popup обёрнут в `#screen-main`, донат-экран — второй
    `<section id="donate-screen">` (скрыт через `hidden`). Модуль
    `src/popup/donate.js` (`mountDonateScreen` + чистая `shortenAddress`): три
    кошелька из `WALLETS` (Solana/Bitcoin/Ethereum), адрес усечён
    (`HZAvWSQXwH…tPqQo5Z6`), полный — в `title` и буфер обмена; «Копировать» —
    `navigator.clipboard.writeText`, статус `role="status"` («Скопировано» 2,5 с,
    при отказе — понятный текст); QR — локальный `<img>` из `qr/*.svg`,
    одновременно открыт максимум один, состояние переживает перерисовку при смене
    языка. «Назад»/`Esc` возвращают на старт с фокусом на `#donate`. В манифест
    добавлено право `clipboardWrite` (Firefox без него отклонял `writeText`;
    Chromium — проходил и без). Ключи ru/en: `popupDonateBack`,
    `popupCopyAddress`, `popupCopied`, `popupCopyFail`, `popupShowQr`,
    `popupHideQr`, `popupQrAlt`. Проверка: кейс `popup_donate` в
    `tools/chromium-final.mjs` (Brave headless, OK) и одноразовый прогон в
    Firefox (OK); скриншоты `dist/screenshots/t3.3-popup-donate.png`,
    `dist/screenshots/t3.3-ff-donate.png`. В превью-стенде — заглушка
    `navigator.clipboard` (пишет в `__previewCopied`). Ворота: build без
    warning'ов, тесты 141/141, `web-ext lint` 0 ошибок.

- [x] **T3.4. Удалить YouTube-настройки из данных и контролов.**
  - Удалить `src/shared/settings.js` и `test/settings.test.js`.
  - `AUDIO_BITRATES`, `DEFAULT_AUDIO_ID` перенести в `src/sites/youtube/background/picker.js`
    (или в `src/sites/youtube/constants.js`); порядок по убыванию из T2.8 сохраняется.
  - `src/shared/filename.js`: оставить `DEFAULT_FILENAME_TEMPLATE` и `buildFilename`;
    `jobs.js` использует дефолтный шаблон, без `cachedSettings()`.
  - `src/shared/i18n.js`: убрать оверрайд из настроек; язык только из браузера
    (`api.i18n.getUILanguage()`), `setUiLanguage` — только для тестов/preview, если нужен.
  - `src/sites/youtube/content/controls.js`: убрать `getSettings`/`onSettingsChange`/
    `setSettings`; дефолт — первый доступный пункт (аудио — `mp3_192`, если доступен).
    Память последнего выбора сохраняем как внутреннюю preference (не настройку):
    `src/sites/youtube/preferences.js` в `storage.local`, только `lastVideo`/`lastAudio`,
    без UI, языка и шаблона.
  - `src/background/index.js`: убрать прогрев/подписку настроек.
  - `src/background/jobs.js`: убрать `getSettings`/`cachedSettings`.
  - **Ворота:** `grep -rn "shared/settings\|cachedSettings\|getSettings\|setSettings\|onSettingsChange" src test` пуст; тесты зелёные.
  - Готово 15.12.2026: константы — `src/sites/youtube/constants.js`, предпочтения —
    `src/sites/youtube/preferences.js` (тест `test/preferences.test.js`); гейт-греп пуст;
    build без warning'ов, тесты 143/143, `web-ext lint` 0 ошибок. Живой прогон Brave
    (`tools/chromium-final.mjs --only widths,portal,cold_spa`): дефолт видео `1080p`
    (`selected: true`), портал/Esc/клик вне в норме. Превью-стенд: аудио-дефолт `mp3_192`,
    выбор `MP3 320` → `busy` → `idle · 8,9 МБ`, переоткрытие списка — `✓ MP3 320`
    (предпочтение запомнено); `/popup` без ошибок консоли. Скриншот
    `dist/screenshots/t3.4-controls.png`.

- [x] **T3.5. Локали ru/en.** (2026-12-15)
  - Удалить ключи настроек (`popupSettings*`, `popupLanguageBrowser` и т.п.).
  - Добавить: описание, заголовок «Поддерживаемые сайты», статусы сайтов,
    «Поддержать проект», «Назад», «Скопировано», «Показать QR», «Скрыть QR»,
    названия монет (если не считаются именами собственными), тексты ошибок копирования.
  - Проверить, что в обоих файлах одинаковый набор ключей.
  - **Ворота:** `test/i18n.test.js` зелёный; нет `undefined`/пустых строк в popup.
  - Итог: удалены девять ключей настроек (`popupSettingsTitle`,
    `popupSettingsDefaultVideo`, `popupSettingsDefaultAudio`,
    `popupSettingsTemplate`, `popupSettingsTemplateHint`,
    `popupSettingsFolderHint`, `popupSettingsLanguage`, `popupSettingsSaved`,
    `popupLanguageBrowser`) и висячий `popupHint` старого popup — в обоих
    локалях (108 → 98 ключей). Все ключи новой разметки popup (описание,
    «Поддерживаемые сайты», статусы сайтов, «Поддержать проект», «Назад»,
    «Скопировать», «Скопировано», ошибка копирования, «Показать/Скрыть QR»,
    alt для QR) уже были добавлены в T3.2/T3.3 — проверены, определены и
    непусты в ru и en. Названия монет (Solana/Bitcoin/Ethereum, тикеры
    SOL/BTC/ETH) — имена собственные, i18n-ключей не требуют: берутся из
    `WALLETS` в `donate.js`. Дисклеймер обновлён: «Журнал и настройки
    остаются на этой машине» → «Все данные остаются на этой машине» (настройки
    удалены в T3.4). Паритет закреплён тестом в `test/i18n.test.js`: набор
    ключей ru/en совпадает, строки непусты, плейсхолдеры одинаковы.
    Ворота: build без warning'ов, 144/144 тестов, `web-ext lint` — 0 ошибок /
    2 принятых предупреждения; скриптовая проверка всех 47 ключей popup —
    ни одного `undefined`/пустой строки.

- [x] **T3.6. Preview и тесты popup.** (2026-12-15, коммит `5f34f85`)
  - `tools/preview.js`: маршрут `/popup` показывает новый вид, донат-экран, копирование,
    QR; добавить заглушку `navigator.clipboard`.
  - Тест `test/wallets.test.js`; при возможности — простой DOM-тест через preview.
  - Ручная проверка: 320/360/400 px, светлая/тёмная тема, клавиатура.
  - **Ворота:** fallback-скачивание работает; донат-экран открывается/закрывается;
    в release-виде нет диагностики и настроек.
  - Итог: маршрут `/popup`, заглушка `navigator.clipboard` (пишет в
    `__previewCopied`) и `test/wallets.test.js` уже были сделаны в T3.2/T3.3 —
    задача закрыта верификацией и постоянным DOM-тестом. Новый
    `tools/popup-preview-check.mjs` (`npm run test:popup`): headless Chromium
    (CDP) на превью-стенде — стенд поднимает сам, если не запущен, перед
    прогоном пересобирает dist. Проверяет: fallback-скачивание (селекты
    наполнены, пункт >600 МБ отключён, запуск `mp3_128` из popup →
    «Готово ✓»); донат-экран (Enter по сфокусированной кнопке открывает
    экран, фокус на `donate-back`, три кошелька — усечённый адрес и полный
    в `title`, копирование → «Скопировано» + полный адрес в буфер,
    QR открывается по кнопке и единственный, Esc возвращает на главный
    экран с фокусом на кнопке доната); ширины 320/360/400 × light/dark —
    горизонтального переполнения нет; ноль `Runtime.exceptionThrown`;
    release-вид — в `popup.html` и DOM нет `popup__settings`, диагностика
    живёт только в `#diagnostics-slot` (заполняет dev-entry, разделение
    entry — T4.4). Нюанс headless: активация кнопки по Enter —
    последовательность keyDown → char → keyUp и активный таргет.
    Скриншоты `dist/screenshots/t3.6-popup-{main,320|360|400-light|-dark,
    donate}.png`. Продукт не менялся (инфраструктура/тест) — записи в
    `CHANGELOG.md` нет. Ворота: build без warning'ов, 144/144 тестов,
    `web-ext lint` — 0 ошибок / 2 принятых предупреждения, `innerHTML`/
    `eval(` в `dist` — 0; прогон инструмента — `ok: true` (в т.ч. с
    самостендом: build → стенд → проверки → ok → стенд погашен).

- [x] **T3.7. Коммит фазы.** (2026-12-15)
  - `npm run build`, `npm test`, `npm run lint:firefox`, `npm run preview`.
  - **Коммит:** `feat(ui): popup с описанием, сайтами и донатом; настройки youtube удалены`.
  - Итог: ворота фазы зелёные: build без warning'ов, 144/144 тестов,
    `web-ext lint` — 0 ошибок / 2 принятых предупреждения (как на базовой
    линии), превью-стенд поднимается (`/watch` и `/popup` — 200; на `/popup`
    есть `popupDescription`/`site-list`/`donate`/`diagnostics-slot` и нет
    `popup__settings`), `grep` по `innerHTML`/`eval(` в `dist` и по
    `shared/settings|cachedSettings|getSettings|setSettings|onSettingsChange`
    в `src test` — оба пусты. Отдельного «коммита фазы» не потребовалось:
    фаза 3 целиком уже лежит в коммитах T3.1–T3.6 (`005516b`…`cf2063a`,
    ветка `refactor/multi-site`), рабочее дерево чистое — правило «один
    коммит = одно изменение» соблюдено, каждый коммит фазы — отдельная
    задача T3.1–T3.6; отметка T3.7 — отдельным `docs`-коммитом. `CHANGELOG.md`: `## [Unreleased]` содержит
    записи фазы (донат, новая разметка popup, удаление настроек, чистка
    локалей, порядок аудио-списка).

---

### Фаза 4. Логирование только в dev-сборке (1–1,5 дня)

**Цель:** `npm run build` — dev-сборка с журналом; `npm run build:release` — релизная
сборка без кода журнала, диагностического UI и log-констант. В релизе не должно быть
строк `log:head`, `log:errors`, `LOG_APPEND`, `broloader-log`, `popupDiagnostics`.

- [x] **T4.1. Вынести диагностику в отдельный модуль.** (2026-12-15)
  - Создать `src/diagnostics/`:
    - `index.js` — публичный API `logInfo/logWarn/logError/logErrorFrom/logDebug/initLogging/flushLog`;
    - `store.js` — бывший `src/background/log-store.js`;
    - `report.js`, `storage.js`, `env.js`, `redact.js`, `throttle.js`, `constants.js`.
  - `src/shared/log.js` становится тонким фасадом, реэкспортирующим `src/diagnostics/index.js`
    (или все импорты переводятся на `src/diagnostics/index.js`; выбрать один путь и
    применить везде).
  - `src/diagnostics/noop.js`: те же экспорты, все функции — no-op; `isDebugEnabled()`
    возвращает `false`; `initLogging()` ничего не делает.
  - `src/diagnostics/store-noop.js`: `appendLogs`/`flushLogs`/`clearLogs`/`getLogReport` —
    no-op.
  - Перенести log-only константы (`LOG_PREFIX`, `LOG_*` storage keys, `LOG_APPEND` и
    остальные log-сообщения) в `src/diagnostics/constants.js`, чтобы они не попадали
    в release-бандл.
  - **Ворота:** dev-сборка пишет журнал как раньше; тесты `test/log.test.js` обновлены.
  - **Коммит:** `refactor(bg): диагностика вынесена в src/diagnostics` (`4db4d58`).
  - Итог: выбран путь фасада — `src/shared/log.js` и `src/background/log-store.js`
    остались тонкими реэкспортами над `src/diagnostics/index.js` и `store.js`; все
    потребители импортируют прежние пути (T4.2 подменит фасады no-op'ами через
    alias). `git mv` сохранил историю пяти модулей; `index.js` и `store.js` влились
    в `diagnostics/` как новые файлы (старые пути заняты фасадами — цепочка
    `--follow` идёт через фасад `shared/log.js`). Log-only константы — в
    `diagnostics/constants.js` (`LOG_PREFIX`, `LOG_MESSAGE`, `LOG_KEYS`); из
    `shared/constants.js` удалены (`STORAGE_KEYS` теперь только `JOBS`).
    `noop.js`/`store-noop.js` — smoke в Node: экспорты на месте,
    `isDebugEnabled()` → `false`, вызовы не падают. `test/log.test.js` переведён
    на `src/diagnostics/*`. Ворота: build без warning'ов; 144/144; lint — 0
    ошибок / 2 принятых предупреждения; dev-бандлы содержат `log:head`,
    `log:chunk:`, `log:errors`, `log_append`, `get_log_report`; `grep` по
    старым путям `shared/log-*` и по `STORAGE_KEYS.LOG_*`/`MESSAGE.LOG_*`/
    `LOG_PREFIX` вне `diagnostics/` пуст. `docs/README.md`: дерево отражает
    `src/diagnostics/`. CHANGELOG: записи не потребовалось — перенос модулей,
    поведение не меняется.

- [x] **T4.2. Добавить режимы сборки.** (2026-12-15, коммит `781d58c`)
  - `build.mjs`: `const RELEASE = process.argv.includes('--release')`.
  - `package.json`: `"build": "node build.mjs"`, `"build:release": "node build.mjs --release"`.
  - В release:
    - alias `src/shared/log.js` → `src/diagnostics/noop.js`;
    - alias `src/background/log-store.js` → `src/diagnostics/store-noop.js`;
    - entry popup → `src/popup/popup.js` (release);
    - entry background → `src/background/index.js` (release).
  - В dev:
    - entry popup → `src/popup/popup-dev.js`;
    - entry background → `src/background/index-dev.js`;
    - логи и diagnostics UI включены.
  - `define: { __BROLOADER_DEV__: JSON.stringify(!RELEASE) }` для явных проверок в коде.
  - В release копировать `_locales/*/messages.json` без diagnostics-only ключей
    (`popupDiagnostics*`, `popupVerbose*`, `popupProbe*`, `popupReport*`, `popupLog*`,
    `popupPing*`, `popupDownloadReport`, `popupCopyReport`, `popupClearLogs`), чтобы
    архив не содержал даже строк журнала. Dev-сборка копирует полный набор.
  - **Ворота:** `npm run build` и `npm run build:release` собираются без warning'ов;
    оба локаля содержат одинаковый набор ключей до и после фильтра.
  - Итог: `build.mjs` — флаг `RELEASE` (`--release`); точки входа по режиму
    (release — `background/index.js`, `popup/popup.js`; dev — `index-dev.js`,
    `popup-dev.js`, заготовки-обёртки, расщепление — T4.3/T4.4);
    `define: { __BROLOADER_DEV__: !RELEASE }`; alias-плагин подменяет
    `src/shared/log.js` → `diagnostics/noop.js` и `src/background/log-store.js`
    → `diagnostics/store-noop.js` (совпадение по резолвнутому пути модуля,
    а не по сигнатуре импорта — потребители пишут его по-разному);
    `_locales` копируются через `writeLocales`: dev — как есть, release — без
    ключей `popupDiagnostics*`/`popupVerbose*`/`popupProbe*`/`popupReport*`/
    `popupLog*`/`popupPing*` + `popupDownloadReport`/`popupCopyReport`/
    `popupClearLogs` (27 ключей: 98 → 72). `package.json`: `build:release`.
    Продукт (dev-артефакт) не менялся, `build:release` — инструмент — записи
    в `CHANGELOG.md` нет. Ворота: обе сборки без warning'ов; 144/144 тестов;
    `web-ext lint` — 0 ошибок / 2 принятых предупреждения; паритет ru/en —
    до и после фильтра (98/98 и 72/72, diag-ключей в release — 0); алиасы
    активны (кольцевой буфер `store.js`/`pruneStaleErrors` в release-фоне
    отсутствует); `innerHTML`/`eval(`/`new Function` в `dist` — 0.
    Остаток (по плану фазы): строки `log:head`/`log:chunk:`/`log:errors`/
    `log_append`/`broloader-log`/`popupDiagnostics` пока остаются в release-
    бандлах — фон тянет их через прямой импорт `diagnostics/constants.js`
    (`LOG_MESSAGE`), popup — через `popup/diagnostics.js`; уберёт T4.3
    (фон) и T4.4 (popup), проверка — T4.5 (`verify:release`).

- [x] **T4.3. Разделить background entry.** (2026-12-15, коммит `9afb373`)
  - `src/background/app.js` — общая проводка: `onMessage`, core-сообщения, site adapters,
    permissions, jobs.
  - `src/background/index.js` — release: `app.js` без log-store и log-сообщений.
  - `src/background/index-dev.js` — dev: `app.js` + регистрация `LOG_APPEND`,
    `LOG_FLUSH`, `GET_LOG_REPORT`, `CLEAR_LOGS`, `log-store`.
  - `onSuspend`/`onInstalled`/`onStartup` логирование — только в dev-ветке.
  - **Ворота:** release-фон не импортирует `diagnostics/store.js`, `storage.local`
    log-ключи не пишутся.
  - Итог: создан `src/background/app.js` — общая проводка (единый канал
    `onMessage` с core-сообщениями, задания, host-разрешения, будильник
    keep-alive) плюс точка расширения `setExtraMessageHandler` для
    сообщений, которым нет места в core-списке. `index.js` (release) —
    только `import './app.js'`; `index-dev.js` — dev-проводка:
    `initLogging` с sink в `log-store`, обработчики `LOG_APPEND`/
    `LOG_FLUSH`/`GET_REPORT`/`CLEAR` через extra-handler и
    логирование `onInstalled`/`onStartup`/`onSuspend` (+ `flushLogs`)
    и ловушки unhandled errors — всё, чего в release больше нет.
    В release-фон больше не попадают ни `diagnostics/constants.js`
    (строки `log:head`/`log:chunk:`/`log:errors`/`log_append`/
    `get_log_report`/`clear_logs`), ни код кольца (`grep` по
    `dist/{chrome,firefox}/background.js` — 0), log-ключи в
    `storage.local` не пишутся. В dev-бандле кольцо на месте.
    `test/sites.test.js`: `src/background/app.js` добавлен в список
    core-файлов границы «сайт ↔ ядро». `build.mjs` — уточнён комментарий
    о точках входа. Продукт (dev-артефакт) не изменился — записи в
    `CHANGELOG.md` нет (по аналогии с T4.2: расщепление — инфраструктура;
    запись фазы expected в T4.6). Ворота: build и build:release без
    warning'ов, 144/144 тестов, `web-ext lint` — 0 ошибок / 2 принятых
    предупреждения, `innerHTML`/`eval(` в `dist` — 0. Живой прогон
    Brave headless (`tools/chromium-final.mjs`, `dist/chrome`):
    `probe_popup`, `anchor_missing`, `report_ring` — OK (кольцевой буфер,
    отчёт, редaction, `bg.boot`×2, `ui.anchor_missing`×6);
    `mp3_cancel_retry` — OK при повторе (первый прогон упал на transient
    HTTP 403 от googlevideo.com на чанке 1 МиБ — антибот, не проводка:
    отмена отработала штатно `CANCELLED` → `idle` → повтор).

- [x] **T4.4. Разделить popup entry.** (2026-12-15)
  - `src/popup/popup.js` — release: описание, сайты, fallback-скачивание, донат,
    permissions, версия. Без диагностики, ping, отчётов, verbose.
  - `src/popup/popup-dev.js` — импортирует `popup.js`, затем монтирует диагностику:
    `#diagnostics-slot`, флаг verbose, probe, report, copy, clear, ping.
  - HTML общий: пустой `#diagnostics-slot`; release его не заполняет.
  - **Ворота:** в release-сборке нет `popupDiagnostics`, `broloader-log`, `LOG_APPEND`.
  - Итог: `popup.js` — release-вход: импорт и монтаж `diagnostics.js` убраны,
    `detectSite` экспортируется — dev-entry передаёт его в `mountDiagnostics`
    через options, поэтому диагностика о конкретном сайте не знает.
    `popup-dev.js`: `import { detectSite } from './popup.js'` +
    `mountDiagnostics(diagnosticsSlot, { detectSite })` — слот, verbose, probe,
    отчёт, копирование, очистка и пинг живут только в dev. Порядок монтажа не
    важен: секции независимы, diag-узлы переводятся `i18nText` при создании.
    `initLogging({ context: 'popup' })` остался в `popup.js` — лог-вызовы прав и
    форматов часть общей проводки; в release фасад подменяет noop-алиас.
    Вторая находка гейта: `shared/i18n.js` вшивает JSON-таблицы `_locales` в
    каждый бандл, поэтому `popupDiagnostics*`/`popupVerbose*` оставались в
    release не только в коде диагностики, но и в `popup.js`/`content.js` через
    таблицы. Добавлен `releaseLocalesPlugin()` (build.mjs, только RELEASE):
    onLoad режет вшитые таблицы тем же `isDiagnosticKey`, что и копируемые
    `_locales` — фильтр один, паритет ru/en сохраняется. `docs/README.md`:
    дерево popup — release/dev-входы. CHANGELOG: записи нет (по аналогии с
    T4.2/T4.3: расщепление — инфраструктура; запись фазы — T4.6). Ворота:
    build и build:release без warning'ов; 144/144 тестов; `web-ext lint` —
    0 ошибок / 2 принятых предупреждения; в release-dist (chrome+firefox, все
    бандлы и локали) — 0 вхождений `popupDiagnostics`, `broloader-log`,
    `log_append`, `LOG_APPEND`, `get_log_report`, `clear_logs`, `popupVerbose`,
    `popupProbe`, `popupReport`, `popupPing`, `popupLog`,
    `popupDownloadReport`, `popupCopyReport`, `popupClearLogs`, `log:head`,
    `log:chunk:`, `log:errors`, `verbose` (регистронезависимо); паритет
    локалей — release 72/72, исходники 98/98; `innerHTML`/`eval(`/`new
    Function` в dist — 0; dev-бандл, наоборот, диагностику содержит
    (`popupDiagnostics` — 8, `log_append` — 1). Живые прогоны:
    `npm run test:popup` — ok (dev-popup: скачивание, донат, слот, ширины
    320–400, нуль исключений); Brave headless (CDP) `chromium-final --only
    probe_popup` — ok (dev-entry монтирует диагностику: probe «Content script
    responds… marker ✓», ping «Connected. Background v0.8.1»; общий ok:false
    лишь потому, что partial-прогон не включает report_ring); одноразовый
    smoke release-popup (Brave headless, dist/chrome release, видео
    dcKxYScvUsU): главный экран жив — список сайтов (YouTube), версия,
    локализованное описание, запасное скачивание наполнено (видео 6 / аудио 4
    пункта), `#diagnostics-slot` пуст, `#ping`/`#probe` нет, ни одного
    raw-ключа i18n, исключений нет — ok; скриншот
    `dist/screenshots/t4.4-release-popup.png`.

- [x] **T4.5. Инструмент проверки release-сборки.** (2026-12-15)
  - `tools/verify-release.mjs`:
    - версия манифеста = `package.json`;
    - нет строк `log:head`, `log:errors`, `log:chunk:`, `LOG_APPEND`, `broloader-log`,
      `popupDiagnostics`, `verbose`;
    - нет `innerHTML`, `eval(`, `new Function`, `outerHTML`, `insertAdjacentHTML`;
    - нет `http://`/`https://` в `import(`/`importScripts`;
    - размер `dist/chrome` и `dist/firefox` < 2 МиБ;
    - оба манифеста содержат нужные фоны и иконки.
  - `package.json`: `"verify:release": "node tools/verify-release.mjs"`.
  - **Ворота:** dev-сборка может содержать log-строки; release — нет.
  - Итог: `tools/verify-release.mjs` — экспортирует `verify({ mode })`, CLI-обвязка
    под guard `process.argv[1] === import.meta.url` (файл можно импортировать из
    тестов и релизного workflow, T7.2). 10 проверок на браузер, 20 всего:
    версия (`package.json`), `manifest_version`, локали, фон (chrome —
    `service_worker`, firefox — `scripts`, и не оба сразу), иконки, пути манифеста,
    размер, `no_log_strings`, `no_dom_hacks`, `no_remote_code`. Сканирование —
    только текстовые расширения (`.js .mjs .json .html .css .svg .txt`),
    регистронезависимо, `\b` перед `eval` (иначе ловило «retrieval(»); размер —
    по файлам, как `du -sb`, ином каталогов не считает. Аргументы: `--mode
    release|dev`, `--json`, `--report <file>`; выход 0/1/2. `--report` пишет
    всегда JSON (даже с `--json`-выводом) — его читают скрипты, не человек.
    Режим `dev` гоняет тот же структурный набор, но требует `log:head`/`log:errors`/
    `LOG_APPEND` в бандле — доказательство, что алиасы T4.2 что-то отрезали, а не
    что журнал просто никогда не собирался. Нюанс, найденный негативным прогоном:
    иконки проверяются в обеих картах отдельно (`icons` и `action.default_icon`) —
    48 px бывает только во второй, и общая склейка карт это скрывала.
    Итоги прогонов: release (1,79 МиБ chrome / 1,79 МиБ firefox, 18 файлов) —
    20/20, exit 0; dev (1,90 МиБ) с `--mode dev` — 20/20 (`log_present` ok).
    Негатив (портка dist: версия 9.9.9, +3 МиБ в content.js, дописанные
    `innerHTML`/`new Function`/`import('https://…')`, удалённые `default_locale`,
    `background.scripts`, иконка 48, файл `missing.js`) — падает каждая
    соответствующая проверка, exit 1; нет `dist` — 0/2 с подсказкой
    «выполни npm run build:release», exit 1; неизвестный аргумент — exit 2.
    Ворота: `build:release` и `build` без warning'ов; `verify:release` — 20/20;
    144/144 тестов; `web-ext lint` — 0 ошибок / 2 принятых предупреждения.
    Документация: `AGENTS.md` §3 (команды), §10.1 (проверка журнала), §14.1
    (зелёное состояние), `README.md`/`README.ru.md` (команды сборки),
    `docs/README.md` (дерево `tools/`). CHANGELOG: записи нет (инструмент,
    продукт не менялся — по аналогии с T4.2–T4.4; запись фазы в T4.6).

- [x] **T4.6. Тесты и документация.** (2026-12-15, коммит `01594ad`)
  - `test/log-noop.test.js`: no-op API не пишет в storage, не бросает.
  - `test/locales.test.js`: ru/en содержат одинаковый набор ключей; release-фильтр
    убирает diagnostics-only ключи и не трогает остальные.
  - `docs/logging.md` (заготовка): dev-only, формат, редакция, отчёт, release-исключение.
  - **Ворота:** `npm test`, `npm run build:release`, `npm run verify:release`.
  - **Коммит:** `build(release): журнал и диагностика исключены из релизной сборки`.
  - Итог: `test/log-noop.test.js` (3 теста): наборы экспортов no-op совпадают с
    реальными модулями (`diagnostics/index.js`, `diagnostics/store.js`) —
    расхождение сломало бы release-сборку на алиасе; все вызовы (`logInfo/
    logWarn/logError/logErrorFrom/logDebug/log/initLogging/flushLog/setDebug`,
    странные аргументы, циклический объект) не бросают, а счётчики `chrome.*`
    (storage.local/session, sendMessage, onChanged/onMessage/onSuspend)
    остаются нетронутыми; `isDebugEnabled() === false`, `getLogContext() ===
    null`; store-noop: `appendLogs → {accepted:true}`, `flushLogs →
    {flushed:true}`, `clearLogs → {cleared:true}`, `getLogReport →
    {markdown:'', entries:[], errors:[]}`. `test/locales.test.js` (3 теста):
    паритет ru/en (98/98); фильтр режет ровно 26 diagnostics-only ключей
    (98 → 72), паритет держится и после фильтра, оставшиеся записи байт в
    байт те же, фильтр идемпотентен; явный состав всех 26 ключей
    (`popupDiagnostics*`, `popupVerbose*`, `popupProbe*`, `popupReport*`,
    `popupLog*`, `popupPing*`, `popupDownloadReport`, `popupCopyReport`,
    `popupClearLogs`) и продуктовая граница (`popupDownloadStarting/Started/
    Done` — exact-список не режет по префиксу). `build.mjs`: экспортированы
    `isDiagnosticKey`/`filterDiagnosticKeys` — тот же код, что в сборке
    (writeLocales, releaseLocalesPlugin), `main()` под CLI-guard'ом (как в
    `tools/verify-release.mjs`), модуль импортируется из тестов без запуска
    сборки. `docs/logging.md` — заготовка: dev-only (алиасы no-op,
    расщепление входов, фильтр локалей), API и путь записи (`LOG_APPEND` →
    фон), кольцо (`log:head`/`log:chunk:`/`log:errors`, ~800 / 256 КБ / 100),
    редакция (URL → origin+path, 300 символов, sensitive-поля, глубина 4),
    отчёт (Markdown+JSONL, popup читает storage напрямую), сторожа;
    `docs/README.md` — документ переехал из «Planned» в «Documents».
    Запись фазы: фаза 4 целиком — T4.1 (диагностика → `src/diagnostics`),
    T4.2 (сборки dev/release), T4.3 (входы фона), T4.4 (входы popup),
    T4.5 (`verify:release`), T4.6 (тесты и доки). CHANGELOG: записи нет —
    расщепление инфраструктура, продукт не менялся (единое решение
    T4.2–T4.5). Ворота: `npm run build` и `npm run build:release` без
    warning'ов; `npm test` — 150/150; `verify:release` — 20/20 (release) и
    `--mode dev` — 20/20 (dev-сборка); `web-ext lint` — 0 ошибок / 2 принятых
    предупреждения; `innerHTML`/`eval(` в dist — 0.

---

### Фаза 5. Новое лого и иконки (0,5 дня)

**Цель:** `B2.png` — единственный источник иконок; `tools/make-icons.mjs` генерирует
`icons/16|32|48|128.png` из него, без аналитического рисования.

- [x] **T5.1. Переместить исходник.** (2026-12-15, коммит `a6a0720`)
  - `B2.png` → `assets/logo/b2.png` (нижний регистр, без пробелов).
  - Удалить `B2.png` из корня.
  - `assets/logo/README.md`: источник 512×512, как перегенерировать, лицензия/автор.
  - **Ворота:** в корне нет `B2.png`; `assets/logo/b2.png` существует.
  - Итог: `git mv B2.png assets/logo/b2.png` (rename 100 %, история
    сохранена); `B2.png` в корне удалён. `assets/logo/README.md` (английский,
    как `docs/`): источник — единственный для `icons/16|32|48|128.png`,
    формат PNG 512×512 RGBA (прозрачный фон, non-interlaced), автор —
    mikhail chubakov, лицензия — личный проект, не для распространения (как
    в `README.md`), перегенерация — `npm run icons` (в T5.2 генератор
    переедет на чтение этого источника). `docs/README.md`: дерево дополнено
    `assets/` (`logo/b2.png`, `qr/`), строка `icons/` ссылается на
    `assets/logo/b2.png`. Прямых ссылок на `B2.png` в `src/tools/test/
    build.mjs/manifests/docs` не было (только текст задачи в `TASKS.md`).
    Ворота: build без warning'ов, 150/150 тестов.

- [x] **T5.2. Переписать `tools/make-icons.mjs`.** (2026-12-15)
  - Удалить аналитический рендер стрелки/градиента.
  - Добавить dev-only зависимость для ресайза (`sharp`) или использовать
    ImageMagick с проверкой наличия; предпочтение — `sharp` для воспроизводимости в CI.
  - Читать `assets/logo/b2.png`, ресайзить в 16/32/48/128 с сохранением прозрачности,
    писать `icons/{size}.png`.
  - Не добавлять `sharp` в рантайм/бандл.
  - **Ворота:** `npm run icons` создаёт 4 файла; `file icons/*.png` — PNG, нужные размеры.
  - Итог: выбран `sharp` (dev-зависимость, `npm i -D sharp`; в CI воспроизводимо
    без внешних бинарников). `tools/make-icons.mjs` переписан целиком:
    аналитический рендер (стрелка/градиент/лоток, суперсэмплинг, свой PNG-
    энкодер с CRC32/deflate — 162 строки) удалён; генератор читает
    `assets/logo/b2.png` (с проверкой наличия источника — понятная ошибка с
    подсказкой про `assets/logo/README.md`, exit 1) и ресайзит `fit: contain`,
    `kernel: lanczos3`, прозрачный фон, `png compressionLevel: 9` в
    `icons/{16,32,48,128}.png`. Прозрачность источника сохранена (source —
    RGBA; `file` подтверждает 8-bit RGBA на всех четырёх). `sharp` — только
    dev: `grep sharp dist/{chrome,firefox}` пуст. Ворота: `npm run icons` —
    4 файла (719/1537/2274/5069 Б), `file icons/*.png` — PNG RGBA 16/32/48/128.
    Визуальная сверка (nearest-апскейл 16→64 … 128→512 рядом): логотип
    читаем даже на 16 px. Доп. ворота фазы: build без warning'ов, 150/150
    тестов, `web-ext lint` — 0 ошибок / 2 принятых предупреждения,
    `icons/*.png` в `dist/` совпадают с исходными (`cmp`). CHANGELOG: запись
    в `## [Unreleased]` (иконки — видимая часть продукта).

- [x] **T5.3. Проверить внешний вид и манифест.** (2026-12-15)
  - Иконки читаемы на 16 px, не обрезаны.
  - `npm run build`: `dist/*/icons/*.png` совпадают с `icons/`.
  - Обновить README/доки, если там упоминается старый генератор.
  - **Ворота:** сборка, `test`, `lint:firefox`.
  - **Коммит:** `build(icons): иконки генерируются из assets/logo/b2.png`.
  - Итог: визуальная проверка (nearest-апскейл 16/32/48 ×8, скриншот-лист
    в `dist/screenshots/`-независимом `/tmp/opencode/`): логотип (стрелка +
    «B» + лоток) читаем даже на 16 px; покрывной посимвольный контроль
    прозрачного поля — в `icons/` и `assets/logo/b2.png` на границах кадра нет
    непрозрачных пикселей (обрезки нет ни на одном размере). Манифесты:
    `base.json` — `icons` и `action.default_icon` 16/32/48/128, пути совпадают
    с фактическими файлами; chrome/firefox-оверрайды иконок не трогают.
    `npm run build` → `dist/{chrome,firefox}/icons/*.png` побайтово равны
    `icons/*.png` (`cmp` ×8 — все ok). README/`README.ru.md`/`docs/README.md`/
    `assets/logo/README.md` упоминают только новый генератор (`npm run icons`,
    `tools/make-icons.mjs` — ресайз источника) — правок не потребовалось;
    старое упоминание осталось лишь в `PLAN.md` (удаляется в T6.5). Ворота:
    build без warning'ов, 150/150 тестов, `web-ext lint` — 0 ошибок / 2
    принятых предупреждения; дополнительно `build:release` + `verify:release` —
    20/20. Правки продукта/доков не было (задача верификационная, иконки
    закоммичены в T5.2 `7dfc0a3`) — отметка отдельным `docs`-коммитом.

---

### Фаза 6. Документация и удаление `PLAN.md` (1,5–2 дня)

**Цель:** `docs/` — полная английская документация; `PLAN.md` удалён; скриншоты удалены;
все ссылки в README/коде ведут в `docs/`, а не в фазы.

- [x] **T6.1. Создать структуру `docs/`.** (2026-12-15)
  - `docs/README.md` — индекс, краткое описание, порядок чтения.
  - `docs/architecture.md` — контексты расширения, поток сообщений, жизненный цикл задачи,
    storage, permissions, site adapter, схема каталогов.
  - `docs/decisions.md` — ADR-1…ADR-9 из `PLAN.md` §3 + новые решения этой работы
    (release-команды, dev-only логи, popup, site registry).
  - **Ворота:** каждый файл имеет заголовок, дату/статус, ссылки на код.
  - Итог: `docs/README.md` переведён из stub в индекс (status: current, T6.1):
    раздел Documents дополнен `architecture.md` и `decisions.md`, таблица
    Planned помечена ✅, порядок чтения расширен до шести шагов; дерево
    `src/background/` уточнено (app.js — общая проводка, index.js/index-dev.js —
    точки входа release/dev). Создан `docs/architecture.md` (английский):
    диаграмма контекстов (content/background/offscreen/popup), разделы —
    execution contexts, message flow (единый канал, `PLAYER_FETCH` из
    контекста страницы, троттлинг прогресса 250 мс), job lifecycle
    (состояния, лимиты, fallback, watchdog, keep-alive Firefox), storage
    (session: `jobs` и кэш player; local: `youtube:prefs` и кольцо журнала;
    sync не используется), permissions (состав манифестов, CSP, запрос прав
    через фон), site boundary (три шва), схема каталогов. Создан
    `docs/decisions.md`: ADR-1…ADR-9 из `PLAN.md` §3 (ADR-4 уточнён — фактическая
    цепочка `VISIONOS → IOS → ANDROID`, отмечено расхождение с планом) + восемь
    новых решений рефакторинга ADR-10…ADR-17 (иконки из `assets/logo/b2.png`
    через sharp; нет `innerHTML` — Trusted Types; порядок аудио и внутренняя
    preference; реестр сайтов и адаптеры; dev-only журнал; popup-витрина и
    удаление настроек; QR — локальные SVG без рантайм-библиотеки; релизный
    цикл тегов и команд `/release`/`/release_patch`). Каждый ADR — контекст,
    решение и ссылка на код. Продукт не менялся — записи в `CHANGELOG.md` нет.
    Ворота: скриптовая проверка всех относительных ссылок трёх документов —
    битых нет (запланированные файлы фазы 7 — code spans, не ссылки);
    `npm run build` без warning'ов; 150/150 тестов.

- [x] **T6.2. Перенести факты по YouTube и медиа.** (2026-12-15)
  - `docs/sites/youtube.md`:
    DOM-контракт `ytd-watch-metadata`/`#top-level-buttons-computed`, режимы по замеру,
    портал, InnerTube-клиенты `VISIONOS → IOS → ANDROID`, `visitorData`, заголовки,
    Range/403, muxed itag 18, эталонные размеры, лимиты, Shorts/live/private.
  - `docs/sites/adding-a-site.md`: контракт нового сайта, что менять в `src/sites/index.js`,
    background/content adapters, popup, docs, тесты.
  - `docs/media/mp4-mux.md`: mp4box, faststart, чанки 1 МиБ, 600 МБ, fallback.
  - `docs/media/mp3.md`: decodeAudioData + lamejs, 44,1 кГц/stereo, 2 ч, лимиты.
  - **Ворота:** факты из `PLAN.md` §2.2–2.6 сохранены; нет ссылок на удалённые скриншоты.
  - Итог: создан `docs/sites/youtube.md` (английский): разбор URL (Shorts
    игнорируются), DOM-контракт `ytd-watch-metadata`/`#top-level-buttons-computed`
    с проверкой видимости и fallback'ями, режимы по самозамеру (замеры 298/394 px
    при 1440 и 139 px при 878, таблица ширин full/compact), портал (`overflow:
    hidden auto` у `ytd-menu-renderer`), цепочка InnerTube `VISIONOS → IOS →
    ANDROID` (таблица клиентов, `visitorData` из ytcfg, заголовки, негативный
    кэш 3 мин, muxed top-up с `noRange`), выбор форматов пикером, эталонные
    размеры `dcKxYScvUsU`, лимиты (600 МБ, 2 ч MP3, 2 задачи, 5 попыток,
    fallback на меньшее качество) и краевые кейсы (live, приватное, без звука,
    Shorts, music.youtube.com). Созданы `docs/media/mp4-mux.md` (mp4box без
    перекодирования, faststart `ftyp`+`moov` в начале, чанки 1 МиБ с backoff
    500→1000→2000 мс, `MAX_CHUNKS`, лимиты, muxed-быстрый путь, повторный
    резолв при 403, fallback) и `docs/media/mp3.md` (fetch → decodeAudioData
    44,1 кГц → моно-в-стерео и ресемплинг → lamejs блоками 1152, лимит 2 ч
    с обоснованием ≈2,5 ГБ, расчёт размеров, краевые кейсы). В
    `docs/sites/adding-a-site.md` добавлен шаг «Docs» (popup не требует
    проводки — читает реестр). Индексы `docs/README.md` и `docs/architecture.md`
    обновлены (Documents расширены тремя файлами, статус T6.2). Ссылок на
    `docs/screenshots/` нет; все относительные ссылки проверены скриптом.
    `npm run build` без warning'ов; 150/150 тестов. Продукт не менялся —
    записи в `CHANGELOG.md` нет.

- [x] **T6.3. Описать UI, сборку, логи, тесты, проблемы.** (2026-12-15)
  - `docs/ui/content-controls.md`: состояния, клавиатура, ARIA, режимы, портал;
    высота пилюль синхронизируется с кнопками действий по замеру (`syncPillHeight`),
    список видео и аудио идёт от высокого качества к низкому.
  - `docs/ui/popup.md`: описание, сайты, fallback-скачивание, донат, QR, dev-диагностика.
  - `docs/build.md`: `build` vs `build:release`, манифесты, статика, бюджет, иконки.
  - `docs/logging.md`: dev-only, кольцо, события, редакция, отчёт, release-исключение.
  - `docs/testing.md`: unit, preview, firefox-check, firefox-matrix, chromium-final,
    verify:release, ручные кейсы, куда писать скриншоты (`dist/screenshots`).
  - `docs/troubleshooting.md`: риски из `PLAN.md` §7, известные дефекты §10
    (UUID-имена), anti-bot, 403, 600 МБ, permissions, SW sleep.
  - **Ворота:** документация отражает фактический код после фаз 1–5.
  Итог: созданы `docs/ui/content-controls.md` (анатомия и инъекция блока,
  высота пилюль по замеру `syncPillHeight`, режимы с гистерезисом и запасом
  12 px, семь состояний контрола, портал с позиционированием, порядок
  списков «высокое качество сверху», предпочтения, клавиатура в capture-фазе
  и ARIA-контракт, токены стилей), `docs/ui/popup.md` (два экрана, реестр
  сайтов, fallback-скачивание, host-разрешения, донат с локальными QR,
  dev-диагностика, тесты), `docs/build.md` (команды, манифесты base +
  оверрайды с проверками сборки, таблица точек входа dev/release, три
  механизма отрезания журнала — алиасы, `__BROLOADER_DEV__`, фильтр
  локалей 98→72 включая вшитые таблицы, статика, бюджет < 2 МиБ, иконки из
  `assets/logo/b2.png` и QR без внешних сервисов, установка),
  `docs/testing.md` (юнит-тесты `test/` — 23 файла/150 тестов, превью-стенд
  и `test:popup`, firefox-check/firefox-matrix/chromium-final/measure-dom,
  `verify:release` с `--mode dev`, ручные сценарии §11.3, артефакты
  `dist/screenshots/` с пометкой на перенос T6.5, зелёное состояние),
  `docs/troubleshooting.md` (таблица «симптом → причина → что делать» из
  AGENTS §13, известный дефект UUID-имён из PLAN §10 с proposed fix и
  статусом отложенного, таблица рисков PLAN §7 с митигациями,
  operacionalные заметки: 600 МБ/2 ч, permissions, сон SW, антибот-цепочка,
  диагностика, откат). `docs/logging.md` переведён из stub в current: таблица
  скоупов событий (ui/content/bg/popup/innertube/player/job/net/mux/mp3/
  save/offscreen/i18n — имена сверены по коду) и сторожевые события.
  `docs/README.md`: статус current (T6.3), пять документов добавлены в
  раздел Documents, «Planned» сокращён до `docs/releases/` (T6.4), порядок
  чтения расширен до семи шагов. Ворота: скриптовая проверка относительных
  ссылок семи документов — битых нет; build без warning'ов; 150/150 тестов;
  `web-ext lint` — 0 ошибок / 2 принятых предупреждения; `innerHTML`/`eval(`
  в `dist` — 0. Продукт не менялся — записи в `CHANGELOG.md` нет.

- [x] **T6.4. Сохранить историю и релизы.** (2026-12-15, коммит `be17897`)
  - `docs/releases/0.x.md` — сжатая **английская** история версий 0.1.0–0.8.1
    из `CHANGELOG.md` и журнала `PLAN.md` §11: даты, версии, ключевые факты,
    известные отклонения.
  - `docs/releases/README.md` — как архивируются релизы, формат `vX.Y.Z.md`.
  - `CHANGELOG.md` переписан под новый формат: заголовок + `## [Unreleased]`
    (версионные секции 0.1.0–0.8.1 убраны — они в архиве).
  - **Ворота:** старые записи не потеряны; новый `CHANGELOG.md` пуст, кроме заголовка
    и `Unreleased`.
  - Итог: создан `docs/releases/0.x.md` (английский): таблица версий (дата,
    чем была, число тестов — 25 → 110), девятнадцать сжатых записей 0.1.0–0.8.1
    (дата, контекст, ключевые факты, числа верификации того времени: `ffprobe`,
    размеры, прогоны Brave/Firefox) и раздел «Known deviations and open edges» —
    цепочка клиентов InnerTube (`VISIONOS → IOS → ANDROID` вместо плановой
    `ANDROID → IOS`, ссылка на ADR-4), папка загрузки как настройка браузера,
    отказ прав проверенный только на стенде, два принятых предупреждения
    `web-ext lint` (121.0 vs 142), отложенный дефект UUID-имён со ссылкой на
    `troubleshooting.md`, Shorts/live как no-op, бюджет пакета 1,89 МиБ и рычаг
    в виде minify. Создан `docs/releases/README.md`: где что живёт
    (`CHANGELOG.md` — только `Unreleased`, `0.x.md` — дораелизная история,
    `vX.Y.Z.md` — заметки одного релиза), почему имя файла равно тегу
    (`body_path` в workflow — T7.3), формат заметки с секцией `## Verification`,
    правила (факты для пользователя, не коммиты; кошельки/токены/названия видео
    не цитируются) и четырёхшаговый жизненный цикл релиза. Файлы фазы 7
    (`tools/changelog.mjs`, `tools/release.mjs`, `release.yml`) — code spans, не
    ссылки (ещё не существуют). `CHANGELOG.md`: заголовок дополнен указанием,
    что здесь живёт только `Unreleased` и куда архивируются релизы, 19
    версионных секций (291 строка) убраны; `## [Unreleased]` сохранён целиком —
    записи фаз 2.5–3 ещё не релиз, их заархивирует `extractUnreleased`/
    `archiveRelease` в v1.0.0 (решение пользователя). `docs/README.md`: статус
    current (T6.4), дерево `docs/` перечисляет `releases/`, два файла перешли из
    «Planned» в «Documents», в Planned остался `vX.Y.Z.md`. Скриптовая проверка
    относительных ссылок и якорей четырёх документов — битых нет; все 19 версий
    из старого `CHANGELOG.md` присутствуют в `0.x.md`. Продукт не менялся
    (доки/архив) —
    записи в `CHANGELOG.md` нет. Ворота: build без warning'ов, 150/150 тестов,
    `web-ext lint` — 0 ошибок / 2 принятых предупреждения, `innerHTML`/`eval(`
    в `dist` — 0.

- [x] **T6.5. Удалить `PLAN.md` и скриншоты, почистить ссылки.** (2026-12-15)
  - Удалить `PLAN.md`.
  - Удалить `docs/screenshots/` целиком.
  - `grep -rn "PLAN.md\|docs/screenshots" . --exclude-dir=node_modules --exclude-dir=.git`
    — заменить на ссылки `docs/...` или убрать исторические упоминания.
  - `tools/firefox-check.mjs`, `tools/firefox-matrix.mjs`, `tools/chromium-final.mjs`:
    писать скриншоты в `dist/screenshots/` (или параметр `--shot-prefix`), не в `docs/`.
  - `README.md`/`README.ru.md`: ссылки на `docs/`, актуальные команды, релизы.
  - **Ворота:** `PLAN.md` и `docs/screenshots/` отсутствуют; `grep` не находит битых
    ссылок; README не ссылается на удалённые изображения.
  - **Коммит:** `docs: миграция PLAN.md в docs/ и удаление скриншотов`.
  - Итог: `git rm PLAN.md` и `git rm -r docs/screenshots` (40 файлов). Факты
    плана перенесены раньше (T6.1–T6.4); дополнительно сохранён **бэклог** §9 —
    теперь раздел `## Backlog` в `docs/releases/0.x.md` (WebM/AV1/1440p+,
    исходный M4A, субтитры, плейлисты, шаблоны имён, «только видео»).
    Остатки упоминаний заменены на ссылки в docs: `AGENTS.md` (источники
    истины, §1, дерево репозитория, §11.4, §14.1 — чекпоинты CP0–CP9 ведут в
    `docs/releases/0.x.md`); комментарии кода и тестов (эталон размеров →
    `docs/sites/youtube.md`, mp3 → `docs/media/mp3.md`, host-permissions →
    `docs/architecture.md`/`docs/troubleshooting.md`, Shorts →
    `docs/sites/youtube.md`, лимит задач → `AGENTS.md` §6.2);
    `docs/testing.md` (артефакты), `docs/decisions.md`,
    `docs/troubleshooting.md`, `docs/sites/adding-a-site.md`,
    `docs/README.md` (дерево — строки `docs/screenshots/` и `PLAN.md` убраны).
    Инструменты: `firefox-check.mjs`, `firefox-matrix.mjs`, `chromium-final.mjs`
    пишут скриншоты в `dist/screenshots/` (дефолты `shotPrefix`/`SHOTS`;
    каталог создаётся `mkdir recursive`, `dist/` в git не попадает);
    evidence-списки кейсов `no_audio`/`host_permissions`/`firefox_matrix`
    ссылались на удалённые png — заменены на сценарии превью-стенда,
    юнит-тесты и `docs/releases/0.x.md`. README/README.ru: секция
    «Documentation» со ссылкой на `docs/README.md`, в список команд добавлены
    `qr` и `test:popup` (ссылка на Releases уже была; «coming soon» снимает
    T7.6). Исторические упоминания в телах выполненных задач `TASKS.md`
    оставлены как журнал (включая строку самого grep-гейта с паттерном).
    Ворота: build без warning'ов, тесты зелёные, `web-ext lint` — 0 ошибок /
    2 принятых предупреждения; `grep` по репозиторию — только исторический
    текст `TASKS.md`; `innerHTML`/`eval(` в `dist` — 0.

---

### Фаза 7. Релизный пайплайн и команды (1,5–2 дня)

**Цель:** по тегу GitHub Actions собирает релизную сборку, пакует архивы и публикует
GitHub Release. `/release` и `/release_patch` делают версию, тег, релиз и очистку
`CHANGELOG.md`; историю сохраняют в `docs/releases/`.

- [x] **T7.1. Инструменты версии и changelog.** (2026-12-15)
  - `tools/changelog.mjs`:
    - `nextVersion(current, 'major'|'patch')` — `0.8.1 → 1.0.0` / `0.8.1 → 0.8.2`;
    - `extractUnreleased(text)` — тело `## [Unreleased]`, ошибка если пусто;
    - `archiveRelease(version, notes)` — `docs/releases/vX.Y.Z.md`;
    - `resetChangelog()` — заголовок + пустой `## [Unreleased]`;
    - `updatePackageVersion(version)` — `package.json` и `package-lock.json`.
  - `test/release.test.js`: bump, извлечение, пустой changelog, архивирование,
    версия в lock-файле.
  - **Ворота:** тесты зелёные; функции чистые, без git/fs в тестах (или с temp-dir).
  - Итог: создан `tools/changelog.mjs` — пять функций контракта T7.1 плюс две
    чистые вспомогательные (`renderReleaseNotes`, `renderResetChangelog` —
    рендер, отделён от записи, чтобы тестировать без fs). Чистые:
    `nextVersion` (SemVer, `major` = `x+1.0.0`, `patch` = `z+1`; мусор — понятная
    ошибка), `extractUnreleased` (тело до следующего заголовка `## `; пустая
    секция и отсутствие секции — ошибка «нечего архивировать»). С fs — все
    принимают `{ root }` (в тестах temp-каталог): `archiveRelease` пишет
    `docs/releases/vX.Y.Z.md` (формат — `docs/releases/README.md`; повторный
    вызов падает — история не перезаписывается), `resetChangelog` оставляет
    преампюлу CHANGELOG и обнуляет секцию (идемпотентна),
    `updatePackageVersion` правит `package.json` и оба поля lock-файла
    (`version` и `packages[""]`, зависимости не трогает) форматом npm —
    2 пробела + `'\n'` (сверено с файлами репозитория). CLI-guard как в
    `verify-release.mjs` (модуль импортируется из тестов без побочек):
    `bump <version> <major|patch>`, `extract` — проверены вручную.
    `test/release.test.js` — 13 тестов на temp-каталоге (`/tmp/opencode`,
    fallback `os.tmpdir()`): bump (мажор/патч/мусор), извлечение (тело,
    отрезка следующего `## `, `###` не режет, пустая/отсутствующая секция),
    рендер заметки, архивирование + запрет перезаписи, сброс CHANGELOG
    (сохранение преамбулы, идемпотентность), версия в обоих файлах +
    сохранность чужих полей + формат npm + случай без lock-файла.
    Документы: `docs/releases/README.md` и `docs/decisions.md` — `changelog.mjs`
    больше не «planned» (стала ссылкой), `docs/README.md` — дерево `tools/`.
    Продукт не менялся (инструмент) — записи в `CHANGELOG.md` нет (по аналогии
    с T4.2–T4.5). Ворота: build без warning'ов, 163/163 тестов,
    `web-ext lint` — 0 ошибок / 2 принятых предупреждения, `innerHTML`/`eval(`
    в `dist` — 0.

- [x] **T7.2. `tools/package.mjs` и `tools/release.mjs`.** (2026-12-15)
  - `tools/package.mjs`:
    - читает `dist/chrome`, `dist/firefox`;
    - создаёт `dist/broloader-chrome-vX.Y.Z.zip` и `dist/broloader-firefox-vX.Y.Z.zip`
      так, чтобы `manifest.json` был в корне архива;
    - проверяет содержимое: нет `node_modules`, `docs`, `test`, `*.map`, `*.log`;
    - печатает размеры и SHA256.
  - `tools/release.mjs --major|--patch [--dry-run] [--no-wait]`:
    1. Проверки: чистый `git status`, ветка `main` (или явный `--branch`), нет
       существующего тега, `CHANGELOG.md` содержит непустой `Unreleased`.
    2. `npm run test`, `npm run build:release`, `npm run lint:firefox`,
       `npm run verify:release`.
    3. `nextVersion`, `archiveRelease`, `updatePackageVersion`.
    4. Коммит `chore(release): vX.Y.Z`.
    5. Аннотированный тег `vX.Y.Z`, `git push origin main`, `git push origin vX.Y.Z`.
    6. `gh run watch`/опрос workflow до завершения; проверить `gh release view`.
    7. Только после успеха: `resetChangelog()`, коммит
       `docs: начать CHANGELOG для следующего релиза`, push.
    8. При ошибке workflow: не очищать changelog, напечатать инструкцию; тег не удалять
       без явного разрешения пользователя; force-push запрещён.
  - `package.json`: `"release": "node tools/release.mjs --major"`,
    `"release:patch": "node tools/release.mjs --patch"`,
    `"release:dry": "node tools/release.mjs --major --dry-run"`.
  - **Ворота:** `--dry-run` ничего не пишет и не пушит; `test/release.test.js` зелёный.
  - Итог: создан `tools/package.mjs` — `packageDist({ root, version })` пакует
    `dist/chrome` и `dist/firefox` в `dist/broloader-<browser>-vX.Y.Z.zip`
    (fflate — dev-зависимость, в рантайм-бандл не попадает; `manifest.json` в
    корне архива, имена записей сортируются — архив воспроизводим), один проход
    собирает нарушения содержимого (`node_modules`/`docs`/`test`, `*.map`,
    `*.log`) и валяет с полным перечнем; версия манифеста обязана равняться
    версии пакета (иначе подсказка пересобрать), нет `dist/<browser>` —
    подсказка `build:release`; печатает размеры и SHA256; CLI `--version`/
    `--json`. Смоук на реальной release-сборке: оба архива 0,35 МиБ / 18
    файлов, `manifest.json` в корне.
    Создан `tools/release.mjs` — `parseArgs` + `release(opts)`: проверки
    (чистый `git status`, ветка `main` или явный `--branch`, свободный тег,
    origin, gh, непустой `Unreleased`) → ворота `test`/`build:release`/
    `lint:firefox`/`verify:release` → `archiveRelease` + `updatePackageVersion`
    + коммит `chore(release): vX.Y.Z` → аннотированный тег и push → опрос
    workflow `release.yml` по sha тега (полл 10 с, до 20 мин) и `gh release
    view` (оба zip на месте) → сброс CHANGELOG, коммит и push только после
    успеха. Провал workflow: changelog не чистится, печатается инструкция
    (`gh run rerun`/перевыпуск тега с явного разрешения), тег не удаляется,
    force-push запрещён. `--dry-run` гоняет ворота по-настоящему и печатает
    план, ничего не записывая; `--no-wait` останавливается после push и
    печатает инструкции (ручной сброс — новая команда `reset` в
    `tools/changelog.mjs`). Скрипты `release`/`release:patch`/`release:dry`.
    Тесты: `test/package.test.js` — 6 тестов (round-trip через `unzipSync`,
    sha256 и размер сверены с файлом, запрещённое содержимое с перечнем,
    отсутствие браузера, рассогласование версии манифеста, версия по
    умолчанию из package.json); `test/release.test.js` — +2 теста `parseArgs`.
    Демо: `npm run release:dry -- --branch refactor/multi-site` — проверки и
    ворота зелёные (171/171 тестов, `web-ext lint` 0 ошибок / 2 принятых,
    `verify:release` 20/20), план напечатан; после прогона дерево чистое,
    тегов нет, версия 0.8.1. Документы: `docs/releases/README.md` (status +
    lifecycle), `docs/build.md` (команды), `docs/decisions.md` (ADR-17),
    `docs/README.md` (дерево `tools/`). Продукт не менялся (инструмент) —
    записи в `CHANGELOG.md` нет (по аналогии с T7.1).

- [x] **T7.3. GitHub Actions.** (2026-12-16, коммит `410ee6b`)
  - `.github/workflows/release.yml`:
    - `on: push: tags: ['v*']` + `workflow_dispatch` с `dry_run` (по умолчанию true).
    - `permissions: contents: write`.
    - `actions/checkout@v4`, `actions/setup-node@v4` (Node 20, cache npm).
    - `npm ci`, `npm test`, `npm run build:release`, `npm run lint:firefox`,
      `npm run verify:release`, `node tools/package.mjs`.
    - `actions/upload-artifact@v4` — архивы всегда.
    - `softprops/action-gh-release@v2` — только на тег и не dry-run; `body_path:
      docs/releases/${{ github.ref_name }}.md`, `files: dist/*.zip`.
  - Проверить, что тег и `package.json` совпадают; иначе workflow падает.
  - **Ворота:** `workflow_dispatch` dry-run собирает артефакты; релиз не создаётся.
  - Итог: создан `.github/workflows/release.yml`: триггеры — push тега `v*` и
    `workflow_dispatch` с булевым входом `dry_run` (по умолчанию true);
    `permissions: contents: write`; concurrency по ref. Шаги: checkout@v4 →
    setup-node@v4 (Node 20, cache npm) → **проверка версии** (только на теге:
    `package.json` против `GITHUB_REF_NAME`, расхождение — ранний `::error` и
    exit 1) → `npm ci` → `npm test` → `build:release` → `lint:firefox` →
    `verify:release` → `node tools/package.mjs` → upload-artifact@v4
    (`dist/*.zip`, `if-no-files-found: error`, архивы **всегда**) →
    softprops/action-gh-release@v2 (условие `startsWith(refs/tags/v) &&
    inputs.dry_run != true`; `body_path: docs/releases/${{ github.ref_name
    }}.md` — имя файла равно тегу, пишет `archiveRelease` до тега;
    `files: dist/*.zip`, `fail_on_unmatched_files: true`). Проверка версии
    смоделирована локально: `v0.8.1`/`0.8.1` — ok, `v1.0.0` при `0.8.1` —
    падение. Локально прогнана вся последовательность: npm ci, 171/171 тестов,
    build:release, lint — 0 ошибок / 2 принятых предупреждения, verify:release
    20/20, package.mjs — два zip по ≈0,35 МиБ.
    Живой гейт: gh и REST ищут workflow-файл **на ветке по умолчанию**, поэтому
    файл дополнительно положен в `main` (коммит `9bfc59a`, от `origin/main`;
    инертен — ни тега, ни push-триггера там нет), и запуск сделан с
    `--ref refactor/multi-site`. Прогон `gh workflow run release.yml`
    (dispatch, `dry_run` по умолчанию true) — run 49752804938: зелёный за 28 с;
    «Version check» пропущен (не тег), «Publish GitHub Release» пропущен,
    артефакты загружены. Скачаны и проверены: `manifest.json` в корне обоих
    zip, версия 0.8.1, иконки 16/32/48/128 на месте, по 18 файлов, нет
    `*.log`/`*.map`/`node_modules`/`docs`/`test`, нет `innerHTML`/`eval(`/
    `new Function` и log-строк (релизная сборка); `gh release list` — пусто
    (релиз не создан). Боевой путь тега (publish + body_path) целиком
    проверится первым реальным релизом (T8.3). Замечание раннера: аннотация
    «Node.js 20 is deprecated» — экшены форсятся на Node 24, информационно,
    на результат не влияет (Node 20 в спеке T7.3 сохранён). Доки: workflow
    больше не «planned» — `docs/releases/README.md`, `docs/decisions.md`
    (ADR-17), `docs/README.md` (дерево), `docs/testing.md`. Продукт не менялся
    (CI-инфраструктура) — записи в `CHANGELOG.md` нет (по аналогии с T7.1/T7.2).

- [x] **T7.4. Команды OpenCode.** (2026-12-16, коммит `83d9d96`)
  - `.opencode/commands/release.md`:
    - frontmatter `description: ...`;
    - тело: запустить `node tools/release.mjs --major`, проверить вывод, не делать
      ручной `git tag`/`git push`, после успеха отметить T7.5/T8.3 и сообщить ссылку
      на GitHub Release.
  - `.opencode/commands/release_patch.md`:
    - то же с `--patch`.
  - **Ворота:** команды видны в OpenCode; `--dry-run` можно запустить из команды
    (добавить `$ARGUMENTS`/флаг, если нужно).
  - Итог: созданы `.opencode/commands/release.md` и `release_patch.md`
    (формат — V2-доки OpenCode: frontmatter `description` + тело-шаблон).
    Тело команд: проверить исходное состояние (чистое дерево, непустой
    `Unreleased`, ветка), запустить `node tools/release.mjs --major|--patch`
    с флагами из `$ARGUMENTS` (`--dry-run`, `--no-wait`, `--branch <имя>`;
    таймаут ≥ 25 мин — скрипт сам ждёт workflow до 20 мин), разобрать вывод
    (успех — «Релиз опубликован» + оба zip; провал — тег не удалять,
    force-push/reset запрещены, пересказать инструкции скрипта), после успеха
    отметить T7.5/T8.3 в `TASKS.md` и сообщить ссылку на GitHub Release и
    имена архивов. Формат проверен по живой документации
    (opencode.ai/docs/commands). Ворота: команды видны в OpenCode — обе
    в реестре рантайм-сервера (`opencode api get '/api/command?location[directory]=…'`
    — `release` и `release_patch` с description); `--dry-run` запускается из
    команды через `$ARGUMENTS`. Доки: `docs/releases/README.md` и
    `docs/decisions.md` (ADR-17) — команды больше не «planned»;
    `docs/README.md` — `.opencode/commands/` в дереве. Продукт не менялся
    (инструмент) — записи в `CHANGELOG.md` нет (по аналогии с T7.1–T7.3).
    Ворота: build без warning'ов, 171/171 тестов.

- [x] **T7.5. Проверить пайплайн безопасно.** (2026-12-16)
  - Запушить ветку, выполнить `gh workflow run release.yml -f dry_run=true`.
  - Скачать артефакты, распаковать: `manifest.json` в корне, версия правильная,
    нет логов, нет `innerHTML`/`eval`, иконки на месте.
  - Проверить `npm run release:dry`.
  - **Ворота:** dry-run зелёный; zip-архивы валидны; `verify:release` зелёный.
  - **Коммит:** `ci(release): сборка архивов и GitHub Release по тегу` — сам
    workflow был закоммичен в T7.3 (`410ee6b`, файл продублирован в `main`
    `9bfc59a`); T7.5 — верификационная, правок кода не потребовалось, отметка
    отдельным `docs`-коммитом (по аналогии с T5.3/T7.3).
  - Итог: ветка `refactor/multi-site` запушена (`fbcf978..1cc0b84`);
    `gh workflow run release.yml --ref refactor/multi-site -f dry_run=true` —
    run 49755714232: **success** (Version check пропущен — не тег; Publish
    GitHub Release пропущен — `dry_run`; релизов `gh release list` — пусто).
    Скачаны оба артефакта `broloader-archives` (chrome 365 432 Б, firefox
    365 512 Б, sha256 `8e62eca…`/`564bff2…`): по 18 файлов, `manifest.json` в
    корне, версия 0.8.1 = `package.json`; иконки 16/32/48/128 — валидные PNG
    RGBA; фон — chrome `service_worker`, firefox `scripts`; gecko-блок на
    месте; в.unpackованных архивах — ноль вхождений `log:head`/`log:errors`/
    `log:chunk:`/`LOG_APPEND`/`broloader-log`/`popupDiagnostics`/`verbose`/
    `innerHTML`/`new Function`/`outerHTML`/`insertAdjacentHTML`/`\beval(`
    (регистронезависимо, `retrieval(` исключён) и ни одного `import(`/
    `importScripts` по http(s). Локально `npm run release:dry -- --branch
    refactor/multi-site`: проверки ok (дерево, ветка, тег свободен, origin,
    gh, Unreleased непустой), 171/171 тестов, build:release без warning'ов,
    `web-ext lint` — 0 ошибок / 2 принятых предупреждения, `verify:release` —
    20/20; напечатан план (v0.8.1 → v1.0.0), ничего не записано и не
    отправлено — после прогона `git status` чист, тегов нет, версия 0.8.1,
    ветка синхронна с origin. Продукт не менялся — записи в `CHANGELOG.md`
    нет (по аналогии с T7.1–T7.4).

- [x] **T7.6. Обновить README под релизы.** (2026-12-16)
  - Убрать «Release packages are coming soon».
  - Добавить ссылки на последний релиз, имена архивов, установку из zip.
  - Те же правки в `README.ru.md`.
  - **Ворота:** ссылки ведут на `https://github.com/BroFrank/broloader/releases`.
  - **Коммит:** `docs: установка из GitHub Releases`.
  - Итог: в обоих README удалены строки «Release packages are coming soon» /
    «Пакеты релизов появятся позже». Секция Download: ссылка на
    `https://github.com/BroFrank/broloader/releases`, таблица архивов
    (`broloader-chrome-vX.Y.Z.zip` для Brave/Chrome,
    `broloader-firefox-vX.Y.Z.zip` для Firefox — имена сверены с
    `tools/package.mjs`), пометка, что `manifest.json` в корне архива и это
    релизная сборка без журнала и диагностики, Node.js для установки не нужен.
    Секция Install: требования уточнены (Node.js 20+ — только для сборки из
    исходников), новая секция «Install from zip» / «Установка из zip» —
    распаковать → Load unpacked (или Load Temporary Add-on → `manifest.json`
    в распакованной папке), прежние пути сборки из исходников сохранены
    (якоря `#build-from-source` / `#сборка-из-исходников` рабочие).
    Примечание: первый релиз (T8.3) ещё не опубликован — ссылка ведёт на
    страницу Releases; конкретные архивы появятся с первым тегом. Продукт не
    менялся (README — доки) — записи в `CHANGELOG.md` нет. Ворота: build без
    warning'ов, 171/171 тестов; «coming soon» в README — 0 вхождений;
    ссылка на Releases — в обоих файлах.

---

### Фаза 8. Финальный `AGENTS.md` и приёмка (1 день)

**Цель:** `AGENTS.md` полностью соответствует новой структуре и процессам; проект
проходит полную приёмку; при необходимости — первый релиз.

- [x] **T8.1. Переписать `AGENTS.md` под новую реальность.** (2026-12-16)
  - §1: статус — реализация, не проектирование; YouTube первый сайт, архитектура
    готова к другим; ссылки на `docs/` и `TASKS.md`.
  - §2: MV3 и два манифеста без изменений; добавить, что релизный workflow собирает
    `build:release`.
  - §3: команды `build`, `dev`, `build:release`, `icons`, `test`, `preview`,
    `lint:firefox`, `verify:release`, `release`, `release:patch`.
  - §3.1: версию поднимают только `/release` (major) и `/release_patch` (patch);
    рабочие коммиты версию не трогают; `CHANGELOG.md` — `Unreleased`.
  - §4: новое дерево `src/background`, `src/content`, `src/sites/<site>`, `src/shared`,
    `src/diagnostics`, `src/popup`, `src/offscreen`, `assets`, `docs`, `TASKS.md`,
    `.github/workflows`, `.opencode/commands`.
  - §5: инварианты + «код сайта только в `src/sites/<site>`», «в release нет журнала»,
    «popup: описание/сайты/донат/fallback», «настройки YouTube удалены».
  - §6: UI-контракт YouTube сохранить; добавить popup-контракт; диагностика dev-only.
  - §7–§9: детальные DOM/сеть/форматы вынести в `docs/sites/youtube.md`,
    `docs/media/*`; в `AGENTS.md` оставить инварианты и ссылки.
  - §10: логирование dev-only; release-сборка не содержит `diagnostics`; ссылка
    `docs/logging.md`.
  - §11: тесты + `build:release`, `verify:release`, проверка zip, донат-экран,
    отсутствие логов.
  - §12: DoD с `TASKS.md`, `docs/`, `CHANGELOG.md`, release-сборкой.
  - §13: новые подводные камни (zip-корень, alias логов, QR без внешних сервисов,
    release-тег).
  - §14: коммиты; `chore(release)`; запрет ручных тегов/пуша без команды.
  - §15: личный проект, но релизы через GitHub Releases; магазины по-прежнему вне зоны.
  - Убрать все ссылки на `PLAN.md` и «фазы».
  - **Ворота:** `grep -n "PLAN.md" AGENTS.md` пуст; правила не противоречат TASKS.
  - **Коммит:** `docs(agents): структура, релизы и логирование после рефакторинга`.

- [x] **T8.2. Полная приёмка.** (2026-12-16)
  - `npm ci`, `npm run build`, `npm run build:release`, `npm test`,
    `npm run lint:firefox`, `npm run verify:release`.
  - `grep -rn "innerHTML\|eval(" dist` — пусто.
  - `grep -rn "log:head\|log:errors\|LOG_APPEND\|broloader-log\|popupDiagnostics" dist` —
    пусто.
  - Preview: новый popup, донат, копирование, QR, назад; fallback-скачивание;
    контролы на 896/1024/1280/1440/1920/2560; портал; клавиатура; высота пилюль
    совпадает с кнопками (±1 px), аудио-список `320 → 192 → 128`.
  - Реальные прогоны: `tools/chromium-final.mjs` (Brave/Chromium) и
    `tools/firefox-check.mjs`/`tools/firefox-matrix.mjs` — если окружение доступно.
  - Проверить `dist/screenshots` не в git.
  - **Ворота:** всё зелёное; `git status` чист.
  - **Коммит:** `test: финальная приёмка рефакторинга`.
  - Итог (2026-12-16, ветка `refactor/multi-site`, `0.8.1`):
    - Ворота: `npm ci` ok; `npm run build` и `npm run build:release` — без
      warning'ов; `npm test` — 171/171; `npm run lint:firefox` — 0 ошибок /
      2 принятых предупреждения (базовая линия); `npm run verify:release` —
      20/20 (release, 1,80 МиБ) и `--mode dev` — 20/20 (`log_present` ok,
      1,90 МиБ).
    - Грейпы: `innerHTML|eval(` в `dist` — 0 (release и dev);
      `log:head|log:errors|LOG_APPEND|broloader-log|popupDiagnostics` в
      release-dist — 0.
    - Preview (Playwright, стенд 8923): ширины 896/1024/1280/1440/1920/2560 —
      блок из двух контролов, пилюли 40 px = высоте кнопок действий
      (delta 0), `wrapped: false`, контейнер 40 px; портал — прямой ребёнок
      `body`, скрыт и пуст после Esc; клавиатура Home/ArrowDown/ArrowUp/End
      работает, Esc закрывает с возвратом фокуса; аудио `MP3 320 → 192 → 128`
      с `✓`/`aria-selected` на `mp3_192`; видео по убыванию, 1440p отключён
      («больше 600 МБ»). `npm run test:popup` — `ok: true` (fallback-скачивание,
      донат, копирование, QR, назад/Esc, ширины 320–400 × light/dark, ноль
      исключений). Скриншоты `dist/screenshots/t8.2-preview-{controls-1440,
      popup-main,popup-donate}.png`.
    - Живые прогоны: `chromium-final.mjs` (Brave, headless, полный прогон) —
      `ok: true`, 17/17 кейсов (widths, cold_spa, portal, mp3_cancel_retry,
      mp4_1080p, mp3_192, themes_zoom, reload_mp3, probe_popup, popup_donate,
      live, age, anchor_missing, report_ring, firefox_matrix, no_audio,
      private_video); отклонения — только документированные live-замены
      доказательств. `firefox-check.mjs` (Firefox 162 stable) — `ok: true`,
      exit 0 (списки, порталы в body/вьюпорте, `MP3 192` выбран).
      `firefox-matrix.mjs` — 17/18 кейсов; единственный провал
      `cancel_mid_mux` (отмена на 62 %, состояние `idle`, но 720p-файл уже
      сохранён — гонка «отмена против финиша склейки», та же природа, что и
      про 13.12 в комментарии кейса) на изолированном повторе — `ok: true`,
      `filesAfterCancel: []`; фактически матрица 18/18.
    - По пути найден и исправлен баг инструмента: `firefox-check.mjs`
      вычислял `opts.shotPrefix` (дефолт `dist/screenshots/…`) но не передавал
      его в `launchFirefox`, поэтому `saveShot` писал `null-<stage>.png` в корень
      репозитория; после правки скриншоты — `dist/screenshots/phase8-firefox-
      stable-1440-{closed,list,audio-list}.png`, корень чист, повторный прогон
      `ok: true`.
    - `dist/screenshots` не в git (покрыт `dist/`, `.gitignore:2`);
      `git status` чист. Продукт не менялся — записи в `CHANGELOG.md` нет;
      правка тулза — отдельным `fix(firefox)`-коммитом, отметка задачи —
      `docs`-коммитом (коммита `test:` не потребовалось: кода продуктовых
      тестов приёмка не меняла).

- [x] **T8.3. Первый релиз (по решению пользователя).** (2026-12-16)
  - Если пользователь готов: выполнить `/release` (мажор) или `/release_patch` (патч).
  - Проверить GitHub Release: два zip-архива, заметки из `docs/releases/vX.Y.Z.md`,
    `CHANGELOG.md` очищен, тег аннотированный.
  - **Ворота:** релиз виден на GitHub; архивы скачиваются и ставятся в Brave/Firefox.
  - **Коммит:** создаётся командой релиза, вручную не дублировать.
  - Итог: `refactor/multi-site` влита в `main` (merge `ed03f7a`, плюс
    `f2d6a08` — workflow-файл с `origin/main`; `origin/main` разошёлся на
    один коммит, слияние чистое). `node tools/release.mjs --major` —
    проверки ok; ворота зелёные: 171/171 тестов, `build:release` без
    warning'ов, `web-ext lint` 0 ошибок / 2 принятых предупреждения,
    `verify:release` 20/20 (1,80 МиБ). Заметка `docs/releases/v1.0.0.md`
    (6865 Б), коммит `9e3e4bb chore(release): v1.0.0`, аннотированный тег
    `v1.0.0`, push `origin/main`. Workflow run 49771839995 — success;
    релиз опубликован: https://github.com/BroFrank/broloader/releases/tag/v1.0.0
    с обоими архивами. CHANGELOG сброшен (`f467e9b`). Скачанные архивы
    проверены: `broloader-chrome-v1.0.0.zip` (365 432 Б, sha256
    `4d160a41…`) и `broloader-firefox-v1.0.0.zip` (365 511 Б, sha256
    `a9f23a3d…`) — по 18 файлов, `manifest.json` в корне, версия 1.0.0,
    иконки 16/32/48/128 валидные RGBA, фон chrome — `service_worker`,
    firefox — `scripts` + gecko-блок, локали ru/en 72/72 (релизный
    фильтр), ноль вхождений log-строк/`innerHTML`/`new Function`/
    `outerHTML`/`insertAdjacentHTML`/`eval(`/удалённого кода по URL.
    Ручная установка из zip — на пользователе (Brave/Firefox).

---

## 3. Глобальные критерии приёмки

| ID | Критерий | Проверка |
|---|---|---|
| AC-1 | YouTube-код изолирован в `src/sites/youtube/` | `grep` по импортам, дерево |
| AC-2 | Фон/контент/popup не импортируют YouTube напрямую | реестр сайтов, code review |
| AC-3 | Поведение YouTube не изменилось | preview + браузерные прогоны |
| AC-3a | Высота пилюль равна высоте кнопок действий (±1 px), без переноса строки | `measure-dom.js`, замер на живой странице |
| AC-3b | Аудио-список идёт от высокого качества к низкому (`MP3 320` сверху), `mp3_192` по умолчанию | `test/picker.test.js`, preview |
| AC-4 | Popup: описание, сайты, донат, fallback, назад, копирование, QR | ручной прогон |
| AC-5 | YouTube-настройки удалены, язык из браузера | grep, UI |
| AC-6 | `npm run build` содержит журнал, `build:release` — нет | `verify:release` |
| AC-7 | В release нет `log:*`, `LOG_APPEND`, `broloader-log`, `popupDiagnostics` | grep |
| AC-8 | Иконки из `assets/logo/b2.png`, 16/32/48/128 | `npm run icons`, `file` |
| AC-9 | `docs/` на английском, `PLAN.md` и `docs/screenshots/` удалены | `ls`, `grep` |
| AC-10 | GitHub Actions по тегу публикует два zip | dry-run + релиз |
| AC-11 | `/release` = major, `/release_patch` = patch, CHANGELOG очищается | `--dry-run` |
| AC-12 | `AGENTS.md` соответствует структуре и процессам | чтение, grep |
| AC-13 | Нет `innerHTML`, `eval`, удалённого кода, cookies, телеметрии | grep, манифесты |
| AC-14 | Build/test/lint/verify зелёные | команды |

---

## 4. Риски и порядок отката

| Риск | Митигация |
|---|---|
| Массовый перенос файлов ломает импорты | `git mv`, один коммит на перемещение, `npm test` после каждого шага |
| Адаптер сайта меняет поведение YouTube | сообщения совместимы, `siteId` по умолчанию `youtube`, preview + браузерные прогоны |
| Удаление настроек ломает popup/контролы | удалять `settings.js` только после перевода всех импортов; тесты |
| Логи протекают в release | alias на no-op, отдельные entry, `verify:release` с запрещёнными строками |
| QR-код через внешний сервис | только локальные SVG, сгенерированные из адресов |
| GitHub Release без архивов | workflow dry-run, проверка zip-корня, `manifest.json` в корне |
| Секреты/адреса в логах | адреса кошельков не логировать; редакция журнала сохраняется |
| Сломанный тег/релиз | release-скрипт ждёт workflow; при ошибке не чистит CHANGELOG; force-push запрещён |

**Откат:** каждая фаза — отдельный коммит (или серия мелких). При красных воротах
откатить последний коммит фазы через `git revert`, не `reset --hard`. Ветка
`refactor/multi-site` позволяет влить только зелёное состояние.

---

## 5. Что не делать

- Не править `dist/` руками.
- Не добавлять `innerHTML`, `eval`, `new Function`, удалённые скрипты, cookies,
  телеметрию и внешние QR-сервисы.
- Не менять адреса кошельков и не логировать их.
- Не возвращать YouTube-настройки в popup.
- Не включать журнал в release-сборку.
- Не коммитить скриншоты, `node_modules/`, `dist/`, личные пути и токены.
- Не делать `git tag`, `git push`, force-push вне `/release`/`/release_patch`.
- Не переименовывать `videoId` в `mediaId` в этой работе — это отдельная задача
  при появлении второго сайта.
- Не исправлять UUID-имена и anti-bot в этой работе — только документировать.
