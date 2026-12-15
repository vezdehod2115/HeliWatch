import { afterEach, expect, it, vi } from 'vitest';
const { load } = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock('@tauri-apps/plugin-sql', () => ({ default: { load } }));
vi.mock('../native/nativeBridge', () => ({ isNativeRuntime: () => true }));
afterEach(() => { vi.restoreAllMocks(); vi.resetModules(); });

it('strict export reports database-open failure and retries opening on the next attempt', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  load.mockRejectedValueOnce(new Error('disk unavailable'))
    .mockResolvedValueOnce({ select: vi.fn(async () => [{ value: 'preserved' }]) });
  const { selectRowsStrict } = await import('./index');
  await expect(selectRowsStrict('SELECT * FROM settings')).rejects.toThrow('открыть SQLite');
  await expect(selectRowsStrict('SELECT * FROM settings')).resolves.toEqual([{ value: 'preserved' }]);
  expect(load).toHaveBeenCalledTimes(2);
});
