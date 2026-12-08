import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { canUseAppUpdates, checkAppUpdate, installAppUpdate, type AppUpdate } from '../native/appUpdate';
import { createAppUpdateStore } from './appUpdate';

vi.mock('../native/appUpdate', () => ({ canUseAppUpdates: vi.fn(), checkAppUpdate: vi.fn(), installAppUpdate: vi.fn() }));
const check = vi.mocked(checkAppUpdate);
const install = vi.mocked(installAppUpdate);
const available = { status: 'available', version: '0.9.96', size: 17_000_000 } satisfies AppUpdate;

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(canUseAppUpdates).mockReturnValue(true);
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  });
});
afterEach(() => vi.unstubAllGlobals());

it('тихая проверка не скачивает APK и не повторяется при каждом открытии главной', async () => {
  const store = createAppUpdateStore();
  check.mockResolvedValue(available);
  await store.getState().check(true);
  await store.getState().check(true);
  await createAppUpdateStore().getState().check(true);
  expect(check).toHaveBeenCalledTimes(1);
  expect(store.getState().result).toEqual(available);
  expect(install).not.toHaveBeenCalled();
  await store.getState().check();
  expect(check).toHaveBeenCalledTimes(2);
});

it('не отправляет параллельные команды и после запроса разрешения ждёт повторного нажатия', async () => {
  const store = createAppUpdateStore();
  check.mockResolvedValue(available);
  await store.getState().install();
  expect(install).not.toHaveBeenCalled();
  await store.getState().check();
  install.mockResolvedValueOnce('permission-required').mockResolvedValueOnce('installer-opened');
  await Promise.all([store.getState().install(), store.getState().install(), store.getState().check()]);
  expect(check).toHaveBeenCalledTimes(1);
  expect(install).toHaveBeenCalledExactlyOnceWith('0.9.96');
  expect(store.getState().message?.text).toContain('снова нажмите');
  await store.getState().install();
  expect(install).toHaveBeenCalledTimes(2);
  expect(store.getState().message?.text).toContain('Подтвердите');
});

it('автопроверка молчит при ошибке, ручная показывает сообщение и возвращает кнопку', async () => {
  const store = createAppUpdateStore();
  check.mockRejectedValue({ message: 'GitHub временно ограничил проверку обновлений' });
  await store.getState().check(true);
  expect(store.getState().message).toBeNull();
  await store.getState().check();
  expect(store.getState()).toMatchObject({ busy: null, message: { error: true, text: 'GitHub временно ограничил проверку обновлений' } });
});
