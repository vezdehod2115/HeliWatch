/*
 * Бэкап (этап 7, §5): один JSON-файл `heliwatch-backup-YYYYMMDD-HHmm.json`.
 *
 * Формат: `{format:"heliwatch-backup", schema:1, app, exportedAt, checksum,
 * profile, identity|null, friends, blocklist, dm_messages, sessions,
 * peer_stats, settings, media?}`. Медиа по умолчанию не включается: фото
 * лежат в файловом кэше и в бэкап не попадают (в §5 поле `media` опционально).
 *
 * Файл выбирается нативным диалогом (SAF на Android возвращает `content://`),
 * а пишет/читает `plugin-fs`: на Android он разрешает content-URI через
 * ContentResolver, на desktop — обычный путь. Диалог добавляет выбранный файл
 * в scope, поэтому прав на весь диск не нужно.
 */

import { open, save } from '@tauri-apps/plugin-dialog';
import { readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';
import {
  BACKUP_SCHEMA,
  BACKUP_FORMAT,
  backupChecksum,
  isBackupFile,
  type BackupFile,
  type BackupIdentity,
  type BackupPayload,
  type BackupProfile,
} from './backupFormat';
import { readProfile, saveProfile, clearProfile } from './repo/profile';
import { readKeys, saveKeys, clearKeys } from './repo/keys';
import { listFriends, importFriend, clearFriends } from './repo/friends';
import { listAllBlocks, importBlockEntry, clearBlocks } from './repo/blocklist';
import {
  listAllDmMessages,
  importDmMessage,
  clearDmMessages,
} from './repo/dm';
import {
  listAllSessions,
  importSession,
  listPeerStats,
  importPeerStats,
  clearSessions,
  clearPeerStats,
} from './repo/stats';
import {
  listSettings,
  writeSettingsBulk,
  clearSettings,
} from './repo/settings';
import { isNativeRuntime } from '../native/nativeBridge';
import { identityFromStored, verifyEnvelopeWithUserId } from '../net/identity';
import { isEnvelope, type Envelope } from '../net/protocol';
import {
  listAllOutbox,
  importOutboxEntry,
  clearOutbox,
} from './repo/outbox';

export const BACKUP_APP_VERSION =
  typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';

export type BackupMode = 'merge' | 'replace';

export interface BackupExportOptions {
  includeIdentity: boolean;
  includeMedia?: boolean;
}

export interface BackupResult {
  ok: boolean;
  cancelled?: boolean;
  path?: string;
  error?: string;
  stats?: BackupRestoreStats;
}

export interface BackupRestoreStats {
  friends: number;
  messages: number;
  sessions: number;
  settings: number;
  identity: boolean;
}

/** Имя файла по §5: `heliwatch-backup-YYYYMMDD-HHmm.json`. */
export function backupFileName(at = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `heliwatch-backup-${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(
    at.getDate(),
  )}-${pad(at.getHours())}${pad(at.getMinutes())}.json`;
}

/** Собрать бэкап из локальной БД (без записи файла). */
export async function buildBackupPayload(
  options: BackupExportOptions,
): Promise<BackupPayload> {
  const [profileRow, keysRow, friends, blocklist, dmMessages, sessions, peerStats, settings, outbox] =
    await Promise.all([
      readProfile(),
      options.includeIdentity ? readKeys() : Promise.resolve(null),
      listFriends(true),
      listAllBlocks(),
      listAllDmMessages(),
      listAllSessions(),
      listPeerStats(),
      listSettings(),
      options.includeIdentity ? listAllOutbox() : Promise.resolve([]),
    ]);

  const profile: BackupProfile | null = profileRow
    ? {
        userId: profileRow.user_id,
        displayName: profileRow.display_name,
        nameColor: profileRow.name_color,
        avatarHash: profileRow.avatar_hash,
        createdAt: Number(profileRow.created_at) || 0,
      }
    : null;

  let identity: BackupIdentity | null = null;
  if (options.includeIdentity && keysRow) {
    try {
      identity = {
        publicJwk: JSON.parse(keysRow.public_jwk) as JsonWebKey,
        privateJwk: JSON.parse(keysRow.private_jwk) as JsonWebKey,
        createdAt: Number(keysRow.created_at) || 0,
      };
    } catch {
      identity = null;
    }
  }

  const payload: BackupPayload = {
    format: BACKUP_FORMAT,
    schema: BACKUP_SCHEMA,
    app: BACKUP_APP_VERSION,
    exportedAt: Date.now(),
    profile,
    identity,
    friends: friends.map((friend) => ({
      userId: friend.userId,
      displayName: friend.displayName,
      nameColor: friend.nameColor,
      avatarHash: friend.avatarHash,
      addedAt: friend.addedAt,
      lastMeetAt: friend.lastMeetAt,
      blocked: friend.blocked,
    })),
    blocklist,
    dmMessages,
    sessions,
    peerStats,
    settings,
    ...(identity ? { outbox: outbox.filter((entry) => entry.status !== 'delivered') } : {}),
  };
  return payload;
}

/** Полный файл: данные + контрольная сумма. */
export async function buildBackupFile(
  options: BackupExportOptions,
): Promise<BackupFile> {
  const payload = await buildBackupPayload(options);
  return { ...payload, checksum: await backupChecksum(payload) };
}

/**
 * Экспорт: диалог сохранения → Rust-команда записи. Возвращает путь, чтобы UI
 * показал, куда сохранилось.
 */
export async function exportBackup(options: BackupExportOptions): Promise<BackupResult> {
  if (!isNativeRuntime()) {
    return {
      ok: false,
      error: 'Экспорт доступен в приложении: в браузере нет системного диалога',
    };
  }
  try {
    const file = await buildBackupFile(options);
    const contents = JSON.stringify(file, null, 2);
    const path = await save({
      defaultPath: backupFileName(),
      filters: [{ name: 'HeliWatch backup', extensions: ['json'] }],
    });
    if (!path) {
      return { ok: false, cancelled: true };
    }
    await writeTextFile(path, contents);
    return { ok: true, path };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Импорт: выбор файла → проверка формата/схемы/checksum → запись по режиму. */
export async function importBackup(mode: BackupMode): Promise<BackupResult> {
  if (!isNativeRuntime()) {
    return {
      ok: false,
      error: 'Импорт доступен в приложении: в браузере нет системного диалога',
    };
  }
  try {
    const selected = await open({
      multiple: false,
      directory: false,
      filters: [{ name: 'HeliWatch backup', extensions: ['json'] }],
    });
    if (!selected || Array.isArray(selected)) {
      return { ok: false, cancelled: true };
    }
    const text = await readTextFile(selected);
    const parsed = await parseBackupText(text);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    const stats = await restoreBackup(parsed.file, mode);
    return { ok: true, path: selected, stats };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function parseBackupText(
  text: string,
): Promise<{ ok: true; file: BackupFile } | { ok: false; error: string }> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: 'Это не JSON-файл бэкапа' };
  }
  if (!isBackupFile(value)) {
    return {
      ok: false,
      error: 'Не бэкап HeliWatch: нужен format=heliwatch-backup и schema=1',
    };
  }
  const { checksum, ...payload } = value;
  const expected = await backupChecksum(payload as BackupPayload);
  if (checksum !== expected) {
    return { ok: false, error: 'Контрольная сумма не совпала: файл повреждён' };
  }
  return { ok: true, file: value };
}

/**
 * Записать бэкап в БД. `merge` не затирает локальные данные (друзья, DM и
 * сессии добавляются, настройки — только недостающие ключи); `replace`
 * заменяет таблицы целиком, включая идентичность, если она есть в файле.
 */
async function validateRestorableIdentity(
  file: BackupFile,
): Promise<{ userId: string; identity: BackupIdentity } | null> {
  if (!file.identity || !file.profile) return null;
  try {
    const derived = await identityFromStored(
      file.identity.publicJwk,
      file.identity.privateJwk,
      file.identity.createdAt,
    );
    if (derived.userId !== file.profile.userId) {
      throw new Error('Идентичность не совпадает с профилем в бэкапе');
    }
    return { userId: derived.userId, identity: file.identity };
  } catch (error) {
    if (error instanceof Error && error.message.includes('не совпадает')) throw error;
    throw new Error('Не удалось проверить ключи идентичности из бэкапа');
  }
}

async function validateRestorableOutbox(
  file: BackupFile,
  identity: { userId: string; identity: BackupIdentity } | null,
) {
  const entries = file.outbox ?? [];
  if (entries.length && !identity) {
    throw new Error('Для восстановления очереди нужен бэкап с проверенной идентичностью');
  }
  const result = [];
  for (const entry of entries) {
    let payload: unknown;
    try {
      payload = JSON.parse(entry.payloadJson);
    } catch {
      throw new Error('В бэкапе есть повреждённая запись очереди доставки');
    }
    if (!isEnvelope(payload) || payload.from !== identity!.userId || payload.to !== entry.toUserId ||
        entry.sig !== payload.sig || !(await verifyEnvelopeWithUserId(payload as Envelope, identity!.userId))) {
      throw new Error('Подпись записи очереди доставки не прошла проверку');
    }
    result.push(entry);
  }
  return result;
}

async function requireWrites(results: boolean[], message: string): Promise<void> {
  if (results.some((result) => !result)) throw new Error(message);
}

export async function restoreBackup(
  file: BackupFile,
  mode: BackupMode,
): Promise<BackupRestoreStats> {
  const snapshot = await buildBackupFile({ includeIdentity: true });
  try {
    return await applyBackup(file, mode);
  } catch (error) {
    try {
      await applyBackup(snapshot, 'replace');
    } catch (rollbackError) {
      throw new Error(
        `Импорт не выполнен, а восстановить исходные данные не удалось: ${
          rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
        }`,
      );
    }
    throw error;
  }
}

async function applyBackup(
  file: BackupFile,
  mode: BackupMode,
): Promise<BackupRestoreStats> {
  const restorableIdentity = await validateRestorableIdentity(file);
  const restorableOutbox = await validateRestorableOutbox(file, restorableIdentity);
  if (mode === 'merge' && restorableOutbox.length > 0) {
    const localKeys = await readKeys();
    if (!localKeys) throw new Error('Для объединения очереди доставки нужна совпадающая локальная идентичность');
    let localIdentity: Awaited<ReturnType<typeof identityFromStored>>;
    try {
      localIdentity = await identityFromStored(
        JSON.parse(localKeys.public_jwk),
        JSON.parse(localKeys.private_jwk),
        localKeys.created_at,
      );
    } catch {
      throw new Error('Не удалось проверить локальную идентичность для очереди доставки');
    }
    if (localIdentity.userId !== restorableIdentity?.userId) {
      throw new Error('Очередь доставки принадлежит другой идентичности');
    }
  }
  const stats: BackupRestoreStats = {
    friends: 0,
    messages: 0,
    sessions: 0,
    settings: 0,
    identity: false,
  };

  if (mode === 'replace') {
    const clearResults = [clearFriends(), clearBlocks(), clearDmMessages(), clearSessions(), clearPeerStats()];
    if (restorableIdentity) clearResults.push(clearOutbox(), clearKeys(), clearProfile());
    await requireWrites(
      await Promise.all(clearResults),
      'Не удалось очистить данные для замены',
    );
  }

  for (const friend of file.friends) {
    if (!(await importFriend(friend))) throw new Error('Не удалось импортировать друга');
    stats.friends += 1;
  }
  for (const entry of file.blocklist) {
    if (!(await importBlockEntry(entry))) throw new Error('Не удалось импортировать блокировку');
  }
  for (const message of file.dmMessages) {
    if (!(await importDmMessage(message))) throw new Error('Не удалось импортировать сообщение');
    stats.messages += 1;
  }
  for (const session of file.sessions) {
    if (!(await importSession(session))) throw new Error('Не удалось импортировать сессию');
    stats.sessions += 1;
  }
  if (!(await importPeerStats(file.peerStats))) throw new Error('Не удалось импортировать статистику');

  if (mode === 'replace') {
    if (!(await clearSettings())) throw new Error('Не удалось очистить настройки');
    if (!(await writeSettingsBulk(file.settings))) throw new Error('Не удалось импортировать настройки');
    stats.settings = file.settings.length;
  } else {
    const local = new Set((await listSettings()).map((entry) => entry.key));
    const missing = file.settings.filter((entry) => !local.has(entry.key));
    if (!(await writeSettingsBulk(missing))) throw new Error('Не удалось импортировать настройки');
    stats.settings = missing.length;
  }

  if (mode === 'replace' && restorableIdentity) {
    const savedKeys = await saveKeys(
      JSON.stringify(restorableIdentity.identity.publicJwk),
      JSON.stringify(restorableIdentity.identity.privateJwk),
      restorableIdentity.identity.createdAt,
    );
    if (!savedKeys) throw new Error('Не удалось сохранить ключи идентичности');
    const savedProfile = await saveProfile({
      userId: restorableIdentity.userId,
      displayName: file.profile!.displayName,
      nameColor: file.profile!.nameColor,
      avatarHash: file.profile!.avatarHash,
      createdAt: file.profile!.createdAt,
    });
    if (!savedProfile) throw new Error('Не удалось сохранить профиль');
    stats.identity = true;
  }
  for (const entry of restorableOutbox) {
    if (!(await importOutboxEntry({ ...entry, status: 'pending', nextAttemptAt: 0 }))) {
      throw new Error('Не удалось восстановить очередь доставки');
    }
  }

  return stats;
}
