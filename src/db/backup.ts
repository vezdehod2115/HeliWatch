/*
 * Бэкап (этап 7, §5): один JSON-файл `heliwatch-backup-YYYYMMDD-HHmm.json`.
 *
 * Формат: `{format:"heliwatch-backup", schema:1, app, exportedAt, checksum,
 * profile, identity|null, friends, blocklist, dm_messages, sessions,
 * peer_stats, settings, profileAvatar?, media?}`. Собственный аватар встроен
 * в JSON; фото чата лежат в файловом кэше и в бэкап не попадают.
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
import { readProfile } from './repo/profile';
import { readKeys } from './repo/keys';
import { listFriends } from './repo/friends';
import { listAllBlocks } from './repo/blocklist';
import { listAllDmMessages } from './repo/dm';
import { listAllSessions, listPeerStats } from './repo/stats';
import { listSettings } from './repo/settings';
import { applyValidatedBackup, verifyIdentityPair } from './restore';
import { isNativeRuntime } from '../native/nativeBridge';
import { identityFromStored, verifyEnvelopeWithUserId } from '../net/identity';
import { isEnvelope, type Envelope } from '../net/protocol';
import { listAllOutbox } from './repo/outbox';
import { exportProfileAvatar, validateProfileAvatar } from './backupAvatar';
import { selectRowsStrict } from './index';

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
  profile: boolean;
  warnings?: string[];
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
      readProfile(selectRowsStrict),
      options.includeIdentity ? readKeys(selectRowsStrict) : Promise.resolve(null),
      listFriends(true, selectRowsStrict),
      listAllBlocks(selectRowsStrict),
      listAllDmMessages(selectRowsStrict),
      listAllSessions(selectRowsStrict),
      listPeerStats(selectRowsStrict),
      listSettings(selectRowsStrict),
      options.includeIdentity ? listAllOutbox(selectRowsStrict) : Promise.resolve([]),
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
      throw new Error('Ключи повреждены. Не удалось создать бэкап с идентичностью');
    }
  }

  const payload: BackupPayload = {
    format: BACKUP_FORMAT,
    schema: BACKUP_SCHEMA,
    app: BACKUP_APP_VERSION,
    exportedAt: Date.now(),
    profile,
    ...(profile?.avatarHash ? { profileAvatar: await exportProfileAvatar(profile.avatarHash) } : {}),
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
 * заменяет таблицы и оформление профиля, включая идентичность, если она есть
 * в файле. Без ключей локальный ID и очередь сохраняются.
 */
async function validateRestorableIdentity(
  file: BackupFile,
): Promise<{ userId: string; identity: BackupIdentity } | null> {
  if (!file.identity) return null;
  if (!file.profile) throw new Error('Для восстановления идентичности нужен профиль');
  try {
    const derived = await identityFromStored(
      file.identity.publicJwk,
      file.identity.privateJwk,
      file.identity.createdAt,
    );
    if (derived.userId !== file.profile.userId) {
      throw new Error('Идентичность не совпадает с профилем в бэкапе');
    }
    await verifyIdentityPair(file.identity.publicJwk, file.identity.privateJwk);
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
    if (!isEnvelope(payload) || payload.id !== entry.id || payload.from !== identity!.userId || payload.to !== entry.toUserId ||
        entry.sig !== payload.sig || !(await verifyEnvelopeWithUserId(payload as Envelope, identity!.userId))) {
      throw new Error('Подпись записи очереди доставки не прошла проверку');
    }
    result.push(entry);
  }
  return result;
}

/** Validate the complete file before any database access or mutation. */
export async function restoreBackup(
  file: BackupFile,
  mode: BackupMode,
): Promise<BackupRestoreStats> {
  if (mode !== 'merge' && mode !== 'replace') throw new Error('Неизвестный режим восстановления');
  if (!isBackupFile(file)) throw new Error('Некорректный формат бэкапа');
  const { checksum, ...payload } = file;
  if (await backupChecksum(payload) !== checksum) throw new Error('Контрольная сумма не совпала: файл повреждён');
  const identity = await validateRestorableIdentity(file);
  const outbox = await validateRestorableOutbox(file, identity);
  const avatarBytes = file.profileAvatar ? await validateProfileAvatar(file.profileAvatar) : null;
  return applyValidatedBackup(file, mode, identity, outbox, avatarBytes);
}
