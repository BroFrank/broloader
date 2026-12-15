#!/usr/bin/env node
// Генератор QR-изображений для донат-экрана popup.
// Источник адресов — src/shared/wallets.js (единственный источник правды),
// библиотека qrcode — только dev-зависимость: в рантайм-бандл не попадает,
// в popup идут статические SVG из assets/qr/ (копируются в dist/qr/).
// Запуск: node tools/make-qr.mjs (или npm run qr).
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { WALLETS } from '../src/shared/wallets.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT_DIR = path.join(ROOT, 'assets', 'qr');
const SIZE_PX = 240;

await mkdir(OUT_DIR, { recursive: true });

for (const wallet of WALLETS) {
  let svg = await QRCode.toString(wallet.address, {
    type: 'svg',
    margin: 2, // тихая зона 2 модуля: требование спецификации для сканера
    errorCorrectionLevel: 'M',
    color: { dark: '#000000ff', light: '#ffffffff' },
  });

  // Фиксированный размер для popup; viewBox уже содержит quiet zone.
  svg = svg.replace('<svg ', `<svg width="${SIZE_PX}" height="${SIZE_PX}" `);

  const file = path.join(OUT_DIR, path.basename(wallet.qr));
  await writeFile(file, `${svg}\n`, 'utf8');
  console.log(`[broloader] assets/qr/${path.basename(file)} — ${wallet.id}: ${svg.length} Б`);
}