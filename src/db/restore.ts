import type { BackupFile, BackupIdentity } from './backupFormat';
import type { BackupMode, BackupRestoreStats } from './backup';
import { executeAtomic, type SqlStatement, type IdentityGuard } from './index';
import { readKeys } from './repo/keys';
import { readProfile } from './repo/profile';
import { identityFromStored } from '../net/identity';
import { stageProfileAvatar } from './backupAvatar';

/** Build every value before opening the transaction. No repository writes here. */
export async function applyValidatedBackup(
  file: BackupFile,
  mode: BackupMode,
  identity: { userId: string; identity: BackupIdentity } | null,
  outbox: NonNullable<BackupFile['outbox']>,
  avatarBytes: Uint8Array | null,
): Promise<BackupRestoreStats> {
  if (mode === 'replace' && file.profile && !identity && !(await readProfile())) {
    throw new Error('Для восстановления профиля без ключей нужен локальный профиль. Перезапустите приложение');
  }
  let identityGuard: IdentityGuard | null = null;
  if (mode === 'merge' && outbox.length) {
    const keys = await readKeys();
    const profile = await readProfile();
    if (!keys || !profile) throw new Error('Для объединения очереди доставки нужна локальная идентичность');
    const local = await identityFromStored(JSON.parse(keys.public_jwk), JSON.parse(keys.private_jwk), keys.created_at);
    // Imported private key has already been checked. Local private key must be identical
    // to it in cryptographic terms, not necessarily in JSON serialization.
    if (local.userId !== identity?.userId || profile.user_id !== local.userId) {
      throw new Error('Очередь доставки принадлежит другой идентичности');
    }
    await verifyIdentityPair(JSON.parse(keys.public_jwk), JSON.parse(keys.private_jwk));
    identityGuard = { publicJwk: keys.public_jwk, privateJwk: keys.private_jwk, userId: profile.user_id };
  }
  const statements: SqlStatement[] = [];
  const add = (query: string, values: unknown[] = []) => statements.push({ query, values });
  if (mode === 'replace') {
    for (const table of ['friends', 'blocklist', 'dm_messages', 'sessions', 'peer_stats', 'settings']) add(`DELETE FROM ${table}`);
    if (identity) for (const table of ['outbox', 'keys', 'profile']) add(`DELETE FROM ${table}`);
  }
  for (const f of file.friends) add(
    `INSERT INTO friends (user_id, display_name, name_color, avatar_hash, added_at, last_meet_at, blocked)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id) DO NOTHING`,
    [f.userId, f.displayName, f.nameColor, f.avatarHash, f.addedAt, f.lastMeetAt, f.blocked ? 1 : 0],
  );
  for (const b of file.blocklist) add(
    `INSERT INTO blocklist (user_id, reason, created_at, expires_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO NOTHING`, [b.userId, b.reason, b.createdAt, b.expiresAt],
  );
  for (const m of file.dmMessages) add(
    `INSERT INTO dm_messages (id, peer_user_id, dir, kind, body, image_path, ts, status, sig)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    [m.id, m.peerUserId, m.dir, m.kind, m.body, m.imagePath, m.ts, m.status, m.sig],
  );
  for (const s of file.sessions) add(
    `INSERT INTO sessions (id, room_code, mode, started_at, ended_at, last_heartbeat, end_reason, peers_json, host_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    [s.id, s.roomCode, s.mode, s.startedAt, s.endedAt, s.lastHeartbeat, s.endReason, JSON.stringify(s.peers), s.hostUserId],
  );
  for (const s of file.peerStats) add(
    `INSERT INTO peer_stats (peer_user_id, day, sessions, seconds_total, seconds_voice, seconds_watch, modes_json, last_meet_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(peer_user_id, day) DO NOTHING`,
    [s.peerUserId, s.day, s.sessions, s.secondsTotal, s.secondsVoice, s.secondsWatch, JSON.stringify(s.modes), s.lastMeetAt],
  );
  const settingsStart = statements.length;
  for (const s of file.settings) add(
    `INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO NOTHING`,
    [s.key, JSON.stringify(s.value)],
  );
  const settingsEnd = statements.length;
  let profileIndex = -1;
  if (mode === 'replace' && identity) {
    add('INSERT INTO keys (id, public_jwk, private_jwk, created_at) VALUES (1, ?, ?, ?)',
      [JSON.stringify(identity.identity.publicJwk), JSON.stringify(identity.identity.privateJwk), identity.identity.createdAt]);
    const p = file.profile!;
    profileIndex = statements.length;
    add('INSERT INTO profile (id, user_id, display_name, name_color, avatar_hash, created_at) VALUES (1, ?, ?, ?, ?, ?)',
      [identity.userId, p.displayName, p.nameColor, p.avatarHash, p.createdAt]);
  } else if (mode === 'replace' && file.profile) {
    const p = file.profile;
    profileIndex = statements.length;
    add('UPDATE profile SET display_name = ?, name_color = ?, avatar_hash = ? WHERE id = 1',
      [p.displayName, p.nameColor, p.avatarHash]);
  }
  for (const e of outbox) {
    // Delivered entries must never be resurrected by an import/merge.
    if (e.status === 'delivered') continue;
    add(`INSERT INTO outbox (id, to_user_id, payload_json, sig, created_at, attempts, next_attempt_at, status)
         VALUES (?, ?, ?, ?, ?, ?, 0, 'pending') ON CONFLICT(id) DO NOTHING`,
    [e.id, e.toUserId, e.payloadJson, e.sig, e.createdAt, e.attempts]);
  }
  if (mode === 'replace' && file.profileAvatar && avatarBytes) {
    statements.push(await stageProfileAvatar(file.profileAvatar, avatarBytes));
  }
  const changed = await executeAtomic(statements, identityGuard);
  return {
    friends: file.friends.length, messages: file.dmMessages.length, sessions: file.sessions.length,
    settings: changed.slice(settingsStart, settingsEnd).reduce((a, b) => a + b, 0),
    identity: mode === 'replace' && identity !== null,
    profile: profileIndex >= 0 && changed[profileIndex]! > 0,
    ...(mode === 'replace' && file.profile?.avatarHash && !file.profileAvatar ? {
      warnings: ['В этом бэкапе нет картинки аватара. Для её переноса создайте новый бэкап в актуальной версии на исходном устройстве'],
    } : {}),
  };
}

/** Importing a public JWK alone does not prove possession of the matching private key. */
export async function verifyIdentityPair(publicJwk: JsonWebKey, privateJwk: JsonWebKey): Promise<void> {
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256' };
  const publicKey = await crypto.subtle.importKey('jwk', publicJwk, algorithm, false, ['verify']);
  const privateKey = await crypto.subtle.importKey('jwk', privateJwk, algorithm, false, ['sign']);
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, challenge);
  if (!(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, signature, challenge))) {
    throw new Error('Ключи идентичности не образуют пару');
  }
}
