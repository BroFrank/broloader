import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { SITES, getSiteForUrl, getSiteMeta } from '../src/sites/index.js';

const WATCH = 'https://www.youtube.com/watch?v=dcKxYScvUsU';

test('getSiteMeta: youtube отдаёт метаданные', () => {
  const site = getSiteMeta('youtube');
  assert.ok(site, 'сайт youtube должен быть в реестре');
  assert.equal(site.id, 'youtube');
  assert.equal(site.name, 'YouTube');
  assert.equal(site.status, 'available');
  assert.ok(Array.isArray(site.matches));
  assert.ok(site.matches.length > 0);
  assert.equal(typeof site.parsePage, 'function');
});

test('getSiteMeta: неизвестный id — null', () => {
  assert.equal(getSiteMeta('vimeo'), null);
  assert.equal(getSiteMeta(''), null);
});

test('getSiteForUrl: совпадение по URL', () => {
  const youtube = getSiteMeta('youtube');
  assert.equal(getSiteForUrl(WATCH), youtube);
  assert.equal(getSiteForUrl('https://m.youtube.com/watch?v=dcKxYScvUsU'), youtube);
  assert.equal(getSiteForUrl('https://music.youtube.com/watch?v=dcKxYScvUsU'), youtube);
  assert.equal(getSiteForUrl('https://www.youtube.com/live/dcKxYScvUsU'), youtube);
  // Стенд превью tools/preview.js — тоже «свой» сайт.
  assert.equal(getSiteForUrl('http://localhost:8923/watch?v=dcKxYScvUsU'), youtube);
  assert.equal(getSiteForUrl('http://127.0.0.1:8923/watch?v=dcKxYScvUsU'), youtube);
});

test('getSiteForUrl: чужие сайты и мусор — null', () => {
  assert.equal(getSiteForUrl('https://example.com/watch?v=dcKxYScvUsU'), null);
  assert.equal(getSiteForUrl('https://notyoutube.com/'), null);
  assert.equal(getSiteForUrl('https://youtube.com.evil.example/'), null);
  assert.equal(getSiteForUrl('not a url'), null);
  assert.equal(getSiteForUrl(''), null);
});

test('parsePage: медиа-идентификатор и null для не-видео', () => {
  const site = getSiteMeta('youtube');
  assert.equal(site.parsePage(WATCH), 'dcKxYScvUsU');
  assert.equal(site.parsePage('https://www.youtube.com/live/dcKxYScvUsU'), 'dcKxYScvUsU');
  assert.equal(site.parsePage('https://www.youtube.com/'), null);
  assert.equal(site.parsePage('https://www.youtube.com/shorts/dcKxYScvUsU'), null);
  assert.equal(site.parsePage('https://example.com/watch?v=dcKxYScvUsU'), null);
});

test('реестр неизменяем', () => {
  assert.ok(Object.isFrozen(SITES));
  for (const site of SITES) {
    assert.ok(Object.isFrozen(site), `сайт ${site.id} должен быть frozen`);
    assert.ok(Object.isFrozen(site.matches), `matches сайта ${site.id} должен быть frozen`);
  }
});

test('content entry не импортирует модули сайта напрямую', async () => {
  // Граница «сайт ↔ ядро» (T2.4): src/content/index.js знает только реестры
  // сайтов (src/sites/index.js) и контентных адаптеров (src/content/sites.js),
  // конкретные модули сайта приходят через адаптер.
  const source = await readFile(new URL('../src/content/index.js', import.meta.url), 'utf8');
  for (const line of source.split('\n')) {
    if (!/^\s*(?:import|export)\b/.test(line)) continue;
    assert.doesNotMatch(
      line,
      /['"][^'"]*sites\/youtube\//,
      `content/index.js импортирует модуль сайта напрямую: ${line}`,
    );
  }
});

test('в реестре нет DOM и сетевых импортов', async () => {
  const files = ['src/sites/index.js', 'src/sites/youtube/url.js'];
  const forbidden = [
    /\bdocument\b/,
    /\bwindow\b/,
    /\bnavigator\b/,
    /\bglobalThis\b/,
    /\bfetch\s*\(/,
    /\bchrome\b/,
    /\bbrowser\b/,
  ];
  for (const file of files) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    for (const line of source.split('\n')) {
      if (!/^\s*(?:import|export)\b/.test(line)) continue;
      for (const match of line.matchAll(/['"]([^'"]+)['"]/g)) {
        assert.ok(
          match[1].startsWith('.'),
          `${file}: импорт не относительный — ${match[1]}`,
        );
      }
    }
    for (const re of forbidden) {
      assert.doesNotMatch(source, re, `${file}: запрещённый глобал ${re}`);
    }
  }
});