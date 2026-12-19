import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { SITES, getSiteForUrl, getSiteMeta } from '../src/sites/index.js';
import { getBackgroundSite } from '../src/background/sites.js';
import { getContentSite } from '../src/content/sites.js';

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

// --- Граница «сайт ↔ ядро» ---------------------------------------------------

// Все строки ядра, знающие о конкретном сайте: они обязаны импортировать
// только реестры (src/sites/index.js, background/sites.js, content/sites.js),
// а не модули src/sites/<id>/*.
const CORE_FILES = [
  'src/content/index.js',
  'src/background/index.js',
  'src/background/app.js',
  'src/background/jobs.js',
  'src/background/media-source.js',
  'src/popup/popup.js',
];

test('ядро не импортирует модули сайта напрямую', async () => {
  // Граница «сайт ↔ ядро» (T2.4): конкретные модули сайта приходят через
  // адаптеры; ядро знает только реестры.
  for (const file of CORE_FILES) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    for (const line of source.split('\n')) {
      // from-строка может стоять на отдельной строке multiline-импорта.
      if (!/\bfrom\s*['"]/.test(line)) continue;
      assert.doesNotMatch(
        line,
        /['"][^'"]*sites\/youtube\//,
        `${file} импортирует модуль сайта напрямую: ${line}`,
      );
    }
  }
});

test('у каждого доступного сайта есть оба адаптера', () => {
  // Реестры адаптеров должны покрывать все доступные сайты реестра —
  // иначе jobs.js/content-entry получают UNKNOWN на живом сайте.
  const requiredBackground = [
    'resolvePlayer',
    'buildFormatOptions',
    'findOption',
    'pickLowerVideoOption',
    'isTooBig',
    'isMp3TooLong',
    'describeFormats',
    'defaultAudioId',
    'filenameTokens',
  ];
  for (const site of SITES) {
    if (site.status !== 'available') continue;
    const background = getBackgroundSite(site.id);
    assert.ok(background, `нет фонового адаптера сайта ${site.id}`);
    for (const name of requiredBackground) {
      assert.equal(typeof background[name], 'function', `${site.id}: адаптер без ${name}`);
    }
    const content = getContentSite(site.id);
    assert.ok(content, `нет контентного адаптера сайта ${site.id}`);
    for (const name of ['init', 'handleMessage', 'cleanup']) {
      assert.equal(typeof content[name], 'function', `${site.id}: контентный адаптер без ${name}`);
    }
  }
});

// Образцы URL из match pattern: «*» в схеме — http и https, «*.host» —
// голый хост и поддомен www, «*» в пути — конкретный сегмент и корень.
function patternSamples(pattern) {
  const split = /^(\*|[a-z][a-z0-9+-]*):\/\/([^/]*)(\/.*)?$/i.exec(pattern);
  assert.ok(split, `некорректный match pattern: ${pattern}`);
  const schemes = split[1] === '*' ? ['https:', 'http:'] : [`${split[1]}:`];
  const hosts = split[2].startsWith('*.')
    ? [split[2].slice(2), `www.${split[2].slice(2)}`]
    : [split[2].replaceAll('*', 'sub')];
  const paths = new Set([split[3] ? split[3].replaceAll('*', 'x') : '/x', '/']);
  const urls = [];
  for (const scheme of schemes) {
    for (const host of hosts) {
      for (const path of paths) urls.push(`${scheme}//${host}${path}`);
    }
  }
  return urls;
}

test('каждый match-паттерн сайта резолвится в этот сайт', () => {
  for (const site of SITES) {
    for (const pattern of site.matches) {
      for (const url of patternSamples(pattern)) {
        assert.equal(getSiteForUrl(url), site, `${site.id}: паттерн ${pattern} не покрыт (${url})`);
      }
    }
  }
});

test('content_scripts манифеста инъектируются только страницы реестра', async () => {
  // Манифест решает, куда браузер кладёт content script; реестр — кто там
  // себя узнаёт. Если контент-скрипт попадёт на страницу, которой
  // реестр не знает, content entry выйдет молча — дрейф должен падать здесь.
  const manifest = JSON.parse(
    await readFile(new URL('../manifests/base.json', import.meta.url), 'utf8'),
  );
  const blocks = manifest.content_scripts ?? [];
  assert.ok(blocks.length > 0, 'в манифесте нет content_scripts');
  for (const block of blocks) {
    for (const pattern of block.matches ?? []) {
      for (const url of patternSamples(pattern)) {
        assert.ok(
          getSiteForUrl(url),
          `манифест инъектирует content script на ${url}, а реестр сайт не узнаёт`,
        );
      }
    }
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