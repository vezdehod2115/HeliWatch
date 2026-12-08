import { invoke } from '@tauri-apps/api/core';
import { isNativeRuntime } from './nativeBridge';

export type AppUpdate =
  | { status: 'unsupported' | 'current' }
  | { status: 'available'; version: string; size: number };

export type UpdateInstallStatus = 'permission-required' | 'installer-opened';

const VERSION = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d?)\.(?:0|[1-9]\d?)$/;

export function canUseAppUpdates(): boolean {
  return isNativeRuntime() && typeof navigator !== 'undefined' && /\bAndroid\b/i.test(navigator.userAgent);
}

export async function checkAppUpdate(): Promise<AppUpdate> {
  if (!canUseAppUpdates()) return { status: 'unsupported' };
  const result = await invoke<Partial<{ status: string; version: string; size: number }> | null>(
    'plugin:heliwatch|app_update_check',
  );
  if (result?.status === 'current' || result?.status === 'unsupported') return { status: result.status };
  if (result?.status === 'available' && typeof result.version === 'string' && VERSION.test(result.version) &&
      typeof result.size === 'number' && Number.isSafeInteger(result.size) && result.size > 0) {
    return { status: 'available', version: result.version, size: result.size };
  }
  throw new Error('Не удалось прочитать сведения об обновлении');
}

/** Передаём только версию, не ссылку. Выбор APK и все проверки делает Android. */
export async function installAppUpdate(version: string): Promise<UpdateInstallStatus> {
  if (!canUseAppUpdates() || !VERSION.test(version)) throw new Error('Версия недоступна для установки');
  const result = await invoke<{ status?: string } | null>('plugin:heliwatch|app_update_install', { version });
  if (result?.status === 'permission-required' || result?.status === 'installer-opened') return result.status;
  throw new Error('Не удалось открыть установку обновления');
}
