import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkAppUpdate, installAppUpdate } from './appUpdate';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const native = vi.mocked(invoke);

beforeEach(() => {
  native.mockReset();
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 15; device)' });
});
afterEach(() => vi.unstubAllGlobals());

it('без Android-моста не вызывает нативные команды', async () => {
  vi.stubGlobal('window', {});
  await expect(checkAppUpdate()).resolves.toEqual({ status: 'unsupported' });
  await expect(installAppUpdate('0.9.96')).rejects.toThrow('Версия недоступна');
  expect(native).not.toHaveBeenCalled();
});

it('передаёт установщику только версию и поддерживает системный запрос разрешения', async () => {
  native.mockResolvedValueOnce({ status: 'available', version: '0.9.96', size: 18_000_000, url: 'ignored' });
  native.mockResolvedValueOnce({ status: 'permission-required' });
  native.mockResolvedValueOnce({ status: 'installer-opened' });
  await expect(checkAppUpdate()).resolves.toEqual({ status: 'available', version: '0.9.96', size: 18_000_000 });
  await expect(installAppUpdate('0.9.96')).resolves.toBe('permission-required');
  await expect(installAppUpdate('0.9.96')).resolves.toBe('installer-opened');
  expect(native.mock.calls).toEqual([
    ['plugin:heliwatch|app_update_check'],
    ['plugin:heliwatch|app_update_install', { version: '0.9.96' }],
    ['plugin:heliwatch|app_update_install', { version: '0.9.96' }],
  ]);
});

it('не принимает повреждённые метаданные или произвольный адрес', async () => {
  native.mockResolvedValueOnce({ status: 'available', version: 'v0.9.96', size: 5 });
  await expect(checkAppUpdate()).rejects.toThrow('Не удалось прочитать сведения');
  await expect(installAppUpdate('https://example.invalid/fake.apk')).rejects.toThrow('Версия недоступна');
  expect(native).toHaveBeenCalledTimes(1);
});
