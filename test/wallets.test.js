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

// Каноничность адресов — независимо от таблицы §1.4: ловит опечатку в самом адресе.
// SOL — base58 без контрольной суммы (проверяем round-trip и каноничность),
// BTC — bech32 с контрольной суммой (BIP-173). У ETH контрольной суммы в этом
// смысле нет (EIP-55 регистр сверяется в ручном прогоне по blockscout).
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BECH32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function base58Decode(str) {
  let num = 0n;
  for (const ch of str) {
    const idx = B58.indexOf(ch);
    assert.ok(idx >= 0, `base58: символ ${ch} вне алфавита`);
    num = num * 58n + BigInt(idx);
  }
  let hex = num.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const bytes = [];
  for (let i = 0; i < str.length && str[i] === '1'; i += 1) bytes.push(0);
  for (const b of Buffer.from(hex, 'hex')) bytes.push(b);
  return Buffer.from(bytes);
}

function base58Encode(bytes) {
  let num = BigInt(`0x${bytes.toString('hex') || '0'}`);
  let out = '';
  while (num > 0n) {
    out = B58[Number(num % 58n)] + out;
    num /= 58n;
  }
  for (const b of bytes) {
    if (b === 0) out = '1' + out;
    else break;
  }
  return out || '1';
}

function bech32ChecksumOk(address) {
  const lower = address.toLowerCase();
  const sep = lower.lastIndexOf('1');
  if (sep < 1) return false;
  const hrp = lower.slice(0, sep);
  const data = [...lower.slice(sep + 1)].map((c) => BECH32.indexOf(c));
  if (data.some((d) => d < 0)) return false;
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  const values = [...hrp].map((c) => c.charCodeAt(0) >> 5)
    .concat(0, [...hrp].map((c) => c.charCodeAt(0) & 31), data);
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i += 1) chk ^= (top >>> i) & 1 ? gen[i] : 0;
  }
  return chk === 1;
}

test('адреса каноничны: SOL base58 round-trip, BTC bech32 checksum', () => {
  const sol = WALLETS.find((w) => w.id === 'solana');
  const btc = WALLETS.find((w) => w.id === 'bitcoin');
  const eth = WALLETS.find((w) => w.id === 'ethereum');

  const solBytes = base58Decode(sol.address);
  assert.equal(solBytes.length, 32, 'solana: адрес — 32 байта');
  assert.equal(base58Encode(solBytes), sol.address, 'solana: адрес каноничен');

  assert.ok(bech32ChecksumOk(btc.address), 'bitcoin: bech32 checksum сходится');
  assert.ok(!bech32ChecksumOk(`${btc.address.slice(0, -1)}q`), 'bitcoin: испорченный адрес не проходит');

  assert.match(eth.address, /^0x[0-9a-fA-F]{40}$/, 'ethereum: 20 байт в hex');
});