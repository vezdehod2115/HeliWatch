import { BaseDirectory, mkdir, writeFile } from '@tauri-apps/plugin-fs';
import { base64UrlDecode, base64UrlEncode } from '../net/identity';
import { sha256Hex } from '../net/blobs';
import { BACKUP_AVATAR_MAX_BYTES, type BackupAvatar } from './backupFormat';
import type { SqlStatement } from './index';
import { readAvatarBytes } from './repo/media';

function avatarMime(bytes: Uint8Array): BackupAvatar['mime'] | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => bytes[i] === byte)) return 'image/png';
  if (String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' &&
      String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return 'image/webp';
  return null;
}

export async function exportProfileAvatar(hash: string): Promise<BackupAvatar> {
  const bytes = await readAvatarBytes(hash);
  if (!bytes) throw new Error('Не удалось прочитать аватар для бэкапа. Выберите аватар заново и повторите экспорт');
  const mime = avatarMime(bytes);
  if (!mime || bytes.length > BACKUP_AVATAR_MAX_BYTES || await sha256Hex(bytes) !== hash) {
    throw new Error('Аватар повреждён или слишком большой. Выберите аватар заново');
  }
  return { hash, mime, data: base64UrlEncode(bytes) };
}

/** Проверка байтов до любых записей в файловую систему и SQLite. */
export async function validateProfileAvatar(avatar: BackupAvatar): Promise<Uint8Array> {
  const bytes = base64UrlDecode(avatar.data);
  if (!bytes.length || bytes.length > BACKUP_AVATAR_MAX_BYTES ||
      base64UrlEncode(bytes) !== avatar.data || avatarMime(bytes) !== avatar.mime ||
      await sha256Hex(bytes) !== avatar.hash) throw new Error('Аватар в бэкапе повреждён');
  return bytes;
}

/**
 * Сначала записываем проверенные байты, индекс добавляется общей транзакцией.
 * При отказе SQLite может остаться только невидимый файл с именем по хешу.
 * Уже существующий файл с таким хешем содержит те же байты.
 */
export async function stageProfileAvatar(avatar: BackupAvatar, bytes: Uint8Array): Promise<SqlStatement> {
  const extension = avatar.mime === 'image/png' ? 'png' : avatar.mime === 'image/webp' ? 'webp' : 'jpg';
  const path = `heliwatch-avatars/${avatar.hash}.${extension}`;
  await mkdir('heliwatch-avatars', { baseDir: BaseDirectory.AppData, recursive: true });
  await writeFile(path, bytes, { baseDir: BaseDirectory.AppData });
  return {
    query: `INSERT INTO avatars (hash, path, size, last_used_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(hash) DO UPDATE SET path = excluded.path, size = excluded.size, last_used_at = excluded.last_used_at`,
    values: [avatar.hash, path, bytes.byteLength, Date.now()],
  };
}
