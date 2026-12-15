# BroLoader

[English](README.md) · **Русский**

Локальное браузерное расширение для удобного скачивания медиа.

## Скачать

Последний релиз — в [GitHub Releases](https://github.com/BroFrank/broloader/releases).

> Пакеты релизов появятся позже. Пока — [сборка из исходников](#сборка-из-исходников).

## Установка

### Требования

- Node.js 20 или новее
- Chrome 116+ либо Firefox 121+

### Сборка из исходников

```bash
npm install
npm run build    # создаст dist/chrome и dist/firefox
```

### Brave / Chrome

1. `npm run build`
2. Открыть `brave://extensions` (или `chrome://extensions`).
3. Включить «Режим разработчика».
4. «Загрузить распакованное расширение» → выбрать папку `dist/chrome`.
5. После пересборки обновлять расширение кнопкой «Обновить» на его карточке.

### Firefox

1. `npm run build`
2. Открыть `about:debugging#/runtime/this-firefox`.
3. «Загрузить временное дополнение…» → выбрать `dist/firefox/manifest.json`.
4. Временное дополнение живёт до перезапуска браузера — после перезапуска загрузить заново.

## Сайты, где работает

| Сайт | Статус |
|---|---|
| [YouTube](https://www.youtube.com) | ✅ страницы просмотра |
| другие | в планах |

## Команды сборки

```bash
npm install          # зависимости сборки (esbuild, web-ext)
npm run build        # dist/chrome и dist/firefox
npm run build:release # релизная сборка: без журнала и диагностики
npm run verify:release # ворота релизной сборки (tools/verify-release.mjs)
npm run dev          # сборка в режиме наблюдения
npm run icons        # перегенерировать icons/16..128.png из assets/logo/b2.png
npm run qr           # перегенерировать assets/qr/*.svg из адресов кошельков
npm run lint:firefox # web-ext lint -s dist/firefox
npm run test         # node --test: размеры и другие чистые функции
npm run test:popup   # headless-проверки popup на превью-стенде
npm run preview      # локальный стенд с макетом страницы YouTube
```

`dist/` — артефакт сборки, руками не правится и не коммитится.

## Документация

Документация — в [`docs/`](docs/README.md) (на английском): архитектура,
записи решений, гид по сайтам, медиа-конвейер, UI, сборка, тесты,
устранение неполадок и история релизов.

## Дисклеймер

BroLoader сделан **в образовательных целях**. Это личный проект без публикации в магазинах; он может содействовать скачиванию контента, на который распространяются [Условия использования YouTube](https://www.youtube.com/t/terms) — используйте на свой риск, для личного некоммерческого использования. BroLoader не аффилирован с YouTube, Google и не одобрен ими. Вся обработка происходит локально в браузере: никакие данные о видео, идентификаторы и аналитика не покидают вашу машину.

## Лицензия

Личный проект, не для распространения. MP3-кодирование использует [lamejs](https://github.com/zhuker/lamejs) (LGPL, см. `src/vendor/lamejs`).