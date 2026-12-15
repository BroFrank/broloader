import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WALLETS } from '../src/shared/wallets.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// Эталонная таблица адресов из TASKS.md §1.4 — единственная сверка «не менять адреса».
const EXPECTED = [
  { id: 'solana', name: 'Solana', ticker: 'SOL', address: 'HZAvWSQXwHQLEh617MgKN5YwpJ5s4PR5ZEFVtPqQo5Z6' },
  { id: 'bitcoin', name: 'Bitcoin', ticker: 'BTC', address: 'bc1qrjpr9ve7sutyfstfrg3he40957gg23c7xfxcq9' },
  { id: 'ethereum', name: 'Ethereum', ticker: 'ETH', address: '0x56be221a3EDe7d50777e884798A32493C64Beb93' },
];

test('WALLETS: три записи, поля на месте', () => {
  assert.equal(WALLETS.length, 3);
  assert.ok(Object.isFrozen(WALLETS));
  for (const wallet of WALLETS) {
    assert.ok(Object.isFrozen(wallet), `кошелёк ${wallet.id} должен быть frozen`);
    assert.ok(wallet.id);
    assert.ok(wallet.name);
    assert.ok(wallet.ticker);
    assert.ok(wallet.address);
  }
});

test('WALLETS: адреса совпадают с таблицей TASKS.md §1.4', () => {
  for (const expected of EXPECTED) {
    const wallet = WALLETS.find((item) => item.id === expected.id);
    assert.ok(wallet, `кошелёк ${expected.id} должен быть в реестре`);
    assert.equal(wallet.name, expected.name);
    assert.equal(wallet.ticker, expected.ticker);
    assert.equal(wallet.address, expected.address, `адрес ${expected.id} не должен меняться`);
  }
});

test('WALLETS: id и адреса уникальны', () => {
  const ids = new Set();
  const addresses = new Set();
  for (const wallet of WALLETS) {
    assert.ok(!ids.has(wallet.id), `дубликат id: ${wallet.id}`);
    assert.ok(!addresses.has(wallet.address), `дубликат адреса: ${wallet.id}`);
    ids.add(wallet.id);
    addresses.add(wallet.address);
  }
});

test('WALLETS: qr-путь не пустой и указывает на файл кошелька', () => {
  for (const wallet of WALLETS) {
    assert.ok(wallet.qr, `qr-путь пустой у ${wallet.id}`);
    assert.equal(wallet.qr, `qr/${wallet.id}.svg`);
  }
});

test('assets/qr: файлы существуют, валидны и без внешних ссылок', async () => {
  for (const wallet of WALLETS) {
    const file = path.join(ROOT, 'assets', wallet.qr);
    const svg = await readFile(file, 'utf8');
    assert.ok(svg.startsWith('<svg'), `${wallet.id}: SVG начинается с <svg`);
    assert.match(svg, /viewBox="0 0 \d+ \d+"/, `${wallet.id}: есть viewBox`);
    assert.match(svg, /width="\d+" height="\d+"/, `${wallet.id}: задан фиксированный размер`);
    // Внешние ссылки — только xmlns-пространство имён; никаких image/xlink/script/url().
    const withoutNamespace = svg.replace('xmlns="http://www.w3.org/2000/svg"', '');
    assert.ok(!withoutNamespace.includes('http'), `${wallet.id}: нет http-ссылок вне xmlns`);
    assert.ok(!withoutNamespace.includes('href'), `${wallet.id}: нет href`);
    assert.ok(!withoutNamespace.includes('<image'), `${wallet.id}: нет встроенных картинок`);
    assert.ok(!withoutNamespace.includes('<script'), `${wallet.id}: нет скриптов`);
    assert.ok(!withoutNamespace.includes('url('), `${wallet.id}: нет url()`);
  }
});