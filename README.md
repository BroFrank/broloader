# BroLoader

Локальное расширение для Brave (Chromium) и Firefox: на странице `youtube.com/watch` под плеером появляются два выпадающих списка — качество видео (MP4) и качество аудио (MP3). В каждом пункте указан размер будущего файла, выбор пункта сразу запускает скачивание.

Расширение личное: не публикуется в магазинах и не обновляется автоматически. Никакой телеметрии, cookies и внешних серверов.

**Статус: версия 0.2.0 — реальное скачивание.** На странице `youtube.com/watch` под плеером появляются два селекта: видео (MP4 240p–1080p) и аудио (MP3 128/192/320). В каждом пункте указан размер файла, выбор сразу запускает скачивание с прогрессом и отменой. Список открывается в портале с непрозрачным фоном. Склейка MP4 и кодирование MP3 идут в offscreen (Chrome) или background page (Firefox). Объём и порядок работ — в [PLAN.md](PLAN.md), правила — в [AGENTS.md](AGENTS.md), изменения — в [CHANGELOG.md](CHANGELOG.md).

Скриншоты: [контролы и список, 1280 px](docs/screenshots/downloads-open-1280.png), [живой YouTube, 878 px](docs/screenshots/phase2-live-878.png).

## Требования

- Node.js 20 или новее
- Brave / Chrome 116+ либо Firefox 121+

## Команды

```bash
npm install          # зависимости сборки (esbuild, web-ext)
npm run build        # dist/chrome и dist/firefox
npm run dev          # сборка в режиме наблюдения
npm run icons        # перегенерировать icons/16..128.png
npm run lint:firefox # web-ext lint -s dist/firefox
npm run test         # node --test: размеры и другие чистые функции
npm run preview      # локальный стенд с макетом страницы YouTube
```

`dist/` — артефакт сборки, руками не правится и не коммитится.

## Установка

### Brave / Chrome

1. `npm run build`
2. Открыть `brave://extensions` (или `chrome://extensions`).
3. Включить «Режим разработчика».
4. «Загрузить распакованное расширение» → выбрать `dist/chrome`.
5. Обновлять после пересборки кнопкой «Обновить» на карточке расширения.

### Firefox

1. `npm run build`
2. Открыть `about:debugging#/runtime/this-firefox`.
3. «Загрузить временное дополнение…» → выбрать `dist/firefox/manifest.json`.
4. Временное дополнение живёт до перезапуска браузера — после перезапуска загрузить заново.

Проверка манифеста: `npm run lint:firefox` (0 ошибок; два ожидаемых предупреждения — `data_collection_permissions` поддерживается с Firefox 140, а `strict_min_version` по правилам проекта равен 121).

## Структура

```
manifests/       base.json + chrome.json / firefox.json, версия подставляется из package.json
src/background/  фон: канал сообщений, InnerTube, форматы, задачи
src/content/     инъекция контролов в страницу YouTube
src/popup/       popup расширения
src/offscreen/   склейка MP4 и кодирование MP3 (Chrome)
src/shared/      общие модули (platform, messaging, bytes, …)
_locales/        ru (по умолчанию) и en
icons/           иконки 16/32/48/128
tools/           генератор иконок, локальный стенд, контракт-сниппет DOM
```

## Лицензия

Личный проект, не для распространения.
