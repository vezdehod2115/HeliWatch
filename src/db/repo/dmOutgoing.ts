import { executeAtomic, type SqlStatement } from '../index';
import type { Envelope } from '../../net/protocol';
import type { DmKind } from './dm';

export interface OutgoingChanges {
  message?: { id: string; kind: DmKind; body: string; ts: number; imagePath?: string | null };
  obsoleteIds?: string[];
  friend?: { displayName: string; nameColor: string; avatarHash?: string | null } | 'remove';
  pendingRequests?: { key: string; value: unknown };
}

/** History, friendship changes and the signed delivery queue commit together. */
export async function persistOutgoing(envelope: Envelope, toUserId: string, changes: OutgoingChanges): Promise<boolean> {
  const statements: SqlStatement[] = [];
  const add = (query: string, values: unknown[]) => statements.push({ query, values });
  const message = changes.message;
  if (message) add(`INSERT INTO dm_messages (id, peer_user_id, dir, kind, body, image_path, ts, status, sig)
    VALUES (?, ?, 'out', ?, ?, ?, ?, 'pending', ?)`,
  [message.id, toUserId, message.kind, message.body, message.imagePath ?? null, message.ts, envelope.sig ?? null]);
  add(`INSERT INTO outbox (id, to_user_id, payload_json, sig, created_at, attempts, next_attempt_at, status)
    VALUES (?, ?, ?, ?, ?, 0, 0, 'pending')`,
  [envelope.id, toUserId, JSON.stringify(envelope), envelope.sig ?? null, Date.now()]);
  for (const id of changes.obsoleteIds ?? []) add('DELETE FROM outbox WHERE id = ?', [id]);
  if (changes.friend === 'remove') add('DELETE FROM friends WHERE user_id = ?', [toUserId]);
  else if (changes.friend) {
    const friend = changes.friend;
    add(`INSERT INTO friends (user_id, display_name, name_color, avatar_hash, added_at, last_meet_at, blocked)
      VALUES (?, ?, ?, ?, ?, NULL, 0) ON CONFLICT(user_id) DO UPDATE SET
      display_name = excluded.display_name, name_color = excluded.name_color,
      avatar_hash = COALESCE(excluded.avatar_hash, friends.avatar_hash)`,
    [toUserId, friend.displayName, friend.nameColor, friend.avatarHash ?? null, Date.now()]);
  }
  if (changes.pendingRequests) add(`INSERT INTO settings (key, value_json) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
  [changes.pendingRequests.key, JSON.stringify(changes.pendingRequests.value)]);
  try {
    await executeAtomic(statements);
    return true;
  } catch {
    return false;
  }
}
