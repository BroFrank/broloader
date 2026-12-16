# CHANGELOG

Формат — [Keep a Changelog](https://keepachangelog.com/ru/1.1.0/), версии — по SemVer.
Здесь живёт только `## [Unreleased]`: версия, тег и заметка релиза делаются командами
`/release` и `/release_patch`, которые переносят записи в `docs/releases/vX.Y.Z.md`
и очищают этот файл. Релизы архивируются в
[docs/releases/](docs/releases/README.md); сжатая история версии 0.1.0–0.8.1 —
[docs/releases/0.x.md](docs/releases/0.x.md).

## [Unreleased]

### Добавлено

- Модуль дискового staging (`src/background/staging.js`): результат задачи
  пишется последовательно чанками в файл OPFS — весь файл не поднимается в
  память (ADR-18; задел под T9.4–T9.6). Уникальное имя файла на job id,
  `finish()` отдаёт `blob:`-URL, размер и ключ очистки; `removeStagedFile`
  и `pruneStaleStaging` убирают файл и сироты; квота/диск и недоступный
  OPFS дают понятную ошибку — новый код `STORAGE_FAILED` и ключи
  `errorStorageFailed` в ru/en. Модуль ещё не подключён к видео-/MP3-
  пайплайнам, поведение продукта пока не меняется.
