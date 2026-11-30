import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashImage, mediaImageUrl, saveAvatar, watchAvatarUrl } from './media';

const cache = vi.hoisted(() => ({
  paths: new Map<string, string>(),
  files: new Map<string, Uint8Array>(),
  readFile: vi.fn((path: string) => Promise.resolve(cache.files.get(path)!)),
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  BaseDirectory: { AppCache: 1, AppData: 2 },
  exists: async () => true,
  mkdir: async () => undefined,
  readFile: cache.readFile,
  remove: async () => undefined,
  writeFile: async (path: string, bytes: Uint8Array) => cache.files.set(path, bytes),
}));

vi.mock('../../native/nativeBridge', () => ({ isNativeRuntime: () => true }));
vi.mock('../index', () => ({
  selectRows: async (sql: string, [key]: string[] = []) => {
    const row = [...cache.paths].find(([hash, path]) => hash === key ||
      (sql.includes('OR path = $1') && path === key));
    return row ? [{ hash: row[0], path: row[1], mime: 'image/jpeg' }] : [];
  },
  executeSql: async (sql: string, [hash, path]: string[]) => {
    if (sql.startsWith('INSERT INTO avatars') && hash && path) {
      cache.paths.set(hash, path);
    }
    return true;
  },
}));

const unsubscribers: Array<() => void> = [];
function watch(hash: string) {
  const onAvatar = vi.fn();
  const unsubscribe = watchAvatarUrl(hash, onAvatar);
  unsubscribers.push(unsubscribe);
  return { onAvatar, unsubscribe };
}

afterEach(() => {
  unsubscribers.splice(0).forEach((unsubscribe) => unsubscribe());
  cache.paths.clear();
  cache.files.clear();
  cache.readFile.mockClear();
});

describe('кэш аватаров для чатов', () => {
  it('обновляет уже видимую заглушку при позднем получении фото', async () => {
    const bytes = Uint8Array.of(1, 2, 3);
    const hash = await hashImage(bytes);
    const { onAvatar } = watch(hash);
    const hidden = watch(hash);
    await vi.waitFor(() => expect(onAvatar).toHaveBeenLastCalledWith(null));
    hidden.unsubscribe();
    await expect(saveAvatar(bytes)).resolves.toBe(hash);
    expect(onAvatar).toHaveBeenLastCalledWith(expect.stringMatching(/^blob:/));
    expect(hidden.onAvatar).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('несколько сообщений автора используют одно чтение и один Blob URL', async () => {
    const hash = 'previous-photo';
    const path = `heliwatch-avatars/${hash}.jpeg`;
    cache.paths.set(hash, path);
    cache.files.set(path, Uint8Array.of(4, 5, 6));
    const first = watch(hash);
    const second = watch(hash);
    await vi.waitFor(() => expect(second.onAvatar).toHaveBeenCalledTimes(1));
    expect(cache.readFile).toHaveBeenCalledTimes(1);
    expect(first.onAvatar).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^blob:/));
    expect(second.onAvatar.mock.calls).toEqual(first.onAvatar.mock.calls);
  });
});

describe('фото в истории комнаты', () => {
  it('восстанавливает фото по пути из SQLite, выдавая комнате независимый Blob URL', async () => {
    const hash = 'saved-room-photo';
    const path = `heliwatch-media/${hash}.jpg`;
    cache.paths.set(hash, path);
    cache.files.set(path, Uint8Array.of(7, 8, 9));
    const shared = await mediaImageUrl(path);
    const owned = await mediaImageUrl(path, { owned: true });
    expect(shared).toMatch(/^blob:/);
    expect(owned).toMatch(/^blob:/);
    expect(owned).not.toBe(shared);
    URL.revokeObjectURL(owned!);
    expect((await fetch(shared!)).ok).toBe(true);
    expect(await mediaImageUrl(hash)).toBe(shared);
    URL.revokeObjectURL(shared!);
  });
});
