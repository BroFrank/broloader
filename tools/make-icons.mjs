#!/usr/bin/env node
// Генератор иконок расширения: PNG 16/32/48/128 из единственного источника
// assets/logo/b2.png. Аналитического рисования больше нет — только ресайз
// источника через sharp (dev-зависимость, в рантайм-бандл не попадает).
import { mkdir, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = path.join(ROOT, 'assets', 'logo', 'b2.png');
const OUT_DIR = path.join(ROOT, 'icons');
const SIZES = [16, 32, 48, 128];

try {
  await access(SRC);
} catch {
  console.error(`[broloader] источник не найден: ${SRC}`);
  console.error('[broloader] положите PNG 512×512 RGBA (см. assets/logo/README.md).');
  process.exit(1);
}

await mkdir(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const png = await sharp(SRC)
    .resize(size, size, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 }, // прозрачность источника сохраняем
      kernel: 'lanczos3', // чёткие края при уменьшении
    })
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toBuffer();
  const file = path.join(OUT_DIR, `${size}.png`);
  await writeFile(file, png);
  console.log(`[broloader] icons/${size}.png — ${png.length} Б`);
}