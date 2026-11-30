import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

const keys = ['STORE_FILE', 'STORE_PASSWORD', 'KEY_ALIAS', 'KEY_PASSWORD']
  .map((key) => `HELIWATCH_SIGNING_${key}`);
const missing = keys.filter((key) => !process.env[key]?.trim());
if (missing.length > 0 || !existsSync(process.env.HELIWATCH_SIGNING_STORE_FILE ?? '')) {
  console.error(missing.length ? `Задайте ${missing.join(', ')}` : 'Файл ключа релиза не найден');
  process.exit(1);
}

const require = createRequire(import.meta.url);
const result = spawnSync(process.execPath, [
  require.resolve('@tauri-apps/cli/tauri.js'), 'android', 'build', '--apk', '--target', 'aarch64',
], { stdio: 'inherit' });
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
