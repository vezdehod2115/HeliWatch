import { create } from 'zustand';
import { canUseAppUpdates, checkAppUpdate, installAppUpdate, type AppUpdate } from '../native/appUpdate';

const CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
const CHECK_KEY = 'heliwatch:ota-last-check';

interface AppUpdateState {
  result: AppUpdate | null;
  busy: 'checking' | 'installing' | null;
  message: { text: string; error?: true } | null;
  check: (automatic?: boolean) => Promise<void>;
  install: () => Promise<void>;
}

function errorText(error: unknown, fallback: string): string {
  // The Android command rejects with a short, localized message. Don’t expose IPC internals.
  const value = typeof error === 'string' ? error
    : error && typeof error === 'object' && 'message' in error ? error.message : null;
  const message = typeof value === 'string' ? value.trim() : '';
  return message.length <= 200 && /[А-Яа-яЁё]/.test(message) ? message : fallback;
}

export function createAppUpdateStore() {
  let lastCheck = 0;
  return create<AppUpdateState>((set, get) => ({
    result: null,
    busy: null,
    message: null,

    check: async (automatic = false) => {
      if (!canUseAppUpdates() || get().busy || get().result?.status === 'unsupported') return;
      const now = Date.now();
      if (automatic) {
        let previous = lastCheck;
        try {
          const stored = Number(localStorage.getItem(CHECK_KEY));
          if (stored <= now && Number.isFinite(stored)) previous = Math.max(previous, stored);
        } catch { /* The in-memory deadline still limits the current session. */ }
        if (previous > 0 && previous <= now && now - previous < CHECK_INTERVAL_MS) return;
      }
      lastCheck = now;
      try { localStorage.setItem(CHECK_KEY, String(now)); } catch { /* Optional cache. */ }
      set({ busy: 'checking', message: null });
      try {
        set({ result: await checkAppUpdate() });
      } catch (error) {
        if (!automatic) set({ message: { error: true, text: errorText(error, 'Не удалось проверить обновления. Проверьте подключение к интернету.') } });
      } finally {
        set({ busy: null });
      }
    },

    install: async () => {
      const { busy, result } = get();
      if (busy || result?.status !== 'available') return;
      set({ busy: 'installing', message: null });
      try {
        const status = await installAppUpdate(result.version);
        set({ message: {
          text: status === 'permission-required'
            ? 'Разрешите установку из этого источника для HeliWatch. Затем вернитесь и снова нажмите «Скачать и установить».'
            : 'Подтвердите обновление в системном установщике Android.',
        } });
      } catch (error) {
        set({ message: { error: true, text: errorText(error, 'Не удалось установить обновление. Попробуйте ещё раз.') } });
      } finally {
        set({ busy: null });
      }
    },
  }));
}

export const useAppUpdateStore = createAppUpdateStore();
