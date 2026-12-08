#!/usr/bin/env node
/** Синхронно меняет версию в package.json, Cargo.toml, tauri.conf.json, versionCode. */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { androidVersionCode } from './android-version.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const version = process.argv[2];
const versionCode = androidVersionCode(version);

if (versionCode === null) {
  process.stderr.write('Использование: pnpm version:set X.Y.Z (Y и Z от 0 до 99, без ведущих нулей; например, 0.9.95)\n');
  process.exit(1);
}

async function updateJson(relativePath, mutate) {
  const filePath = path.join(root, relativePath);
  const data = JSON.parse(await readFile(filePath, 'utf8'));
  mutate(data);
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  process.stdout.write(`[version] ${relativePath}: ${data.version}\n`);
}

async function updateCargo(relativePath) {
  const filePath = path.join(root, relativePath);
  const content = await readFile(filePath, 'utf8');
  const next = content.replace(
    /(\[package\][\s\S]*?\nversion\s*=\s*")[^"]+(")/,
    `$1${version}$2`,
  );
  if (next !== content) {
    await writeFile(filePath, next, 'utf8');
  } else if (!content.includes(`\nversion = "${version}"`)) {
    throw new Error(`не найдена версия в ${relativePath}`);
  }
  process.stdout.write(`[version] ${relativePath}: ${version}\n`);
}

await updateJson('package.json', (data) => {
  data.version = version;
});
await updateJson('src-tauri/tauri.conf.json', (data) => {
  data.version = version;
  data.bundle = data.bundle ?? {};
  data.bundle.android = data.bundle.android ?? {};
  data.bundle.android.versionCode = versionCode;
});
await updateCargo('src-tauri/Cargo.toml');
await updateCargo('src-tauri/plugins/heliwatch/Cargo.toml');

process.stdout.write(`[version] versionCode = ${versionCode}\n`);
process.stdout.write('[version] готово. Cargo.lock обновится при следующей сборке.\n');
