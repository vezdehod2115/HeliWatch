import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createIdentity, signEnvelope } from '../net/identity';
import { createEnvelope } from '../net/protocol';
import { BACKUP_FORMAT, BACKUP_SCHEMA, backupChecksum, type BackupPayload } from './backupFormat';

const db = vi.hoisted(() => ({
  readProfile: vi.fn(), saveProfile: vi.fn(), clearProfile: vi.fn(),
  readKeys: vi.fn(), saveKeys: vi.fn(), clearKeys: vi.fn(),
  listFriends: vi.fn(), importFriend: vi.fn(), clearFriends: vi.fn(),
  listAllBlocks: vi.fn(), importBlockEntry: vi.fn(), clearBlocks: vi.fn(),
  listAllDmMessages: vi.fn(), importDmMessage: vi.fn(), clearDmMessages: vi.fn(),
  listAllSessions: vi.fn(), importSession: vi.fn(), listPeerStats: vi.fn(), importPeerStats: vi.fn(),
  clearSessions: vi.fn(), clearPeerStats: vi.fn(),
  listSettings: vi.fn(), writeSettingsBulk: vi.fn(), clearSettings: vi.fn(),
  listAllOutbox: vi.fn(), importOutboxEntry: vi.fn(), clearOutbox: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock('@tauri-apps/plugin-fs', () => ({ readTextFile: vi.fn(), writeTextFile: vi.fn() }));
vi.mock('./repo/profile', () => ({ readProfile: db.readProfile, saveProfile: db.saveProfile, clearProfile: db.clearProfile }));
vi.mock('./repo/keys', () => ({ readKeys: db.readKeys, saveKeys: db.saveKeys, clearKeys: db.clearKeys }));
vi.mock('./repo/friends', () => ({ listFriends: db.listFriends, importFriend: db.importFriend, clearFriends: db.clearFriends }));
vi.mock('./repo/blocklist', () => ({ listAllBlocks: db.listAllBlocks, importBlockEntry: db.importBlockEntry, clearBlocks: db.clearBlocks }));
vi.mock('./repo/dm', () => ({ listAllDmMessages: db.listAllDmMessages, importDmMessage: db.importDmMessage, clearDmMessages: db.clearDmMessages }));
vi.mock('./repo/stats', () => ({
  listAllSessions: db.listAllSessions, importSession: db.importSession, listPeerStats: db.listPeerStats,
  importPeerStats: db.importPeerStats, clearSessions: db.clearSessions, clearPeerStats: db.clearPeerStats,
}));
vi.mock('./repo/settings', () => ({ listSettings: db.listSettings, writeSettingsBulk: db.writeSettingsBulk, clearSettings: db.clearSettings }));
vi.mock('./repo/outbox', () => ({ listAllOutbox: db.listAllOutbox, importOutboxEntry: db.importOutboxEntry, clearOutbox: db.clearOutbox }));
vi.mock('../native/nativeBridge', () => ({ isNativeRuntime: () => false }));

import { restoreBackup } from './backup';

function basePayload(): BackupPayload {
  return {
    format: BACKUP_FORMAT,
    schema: BACKUP_SCHEMA,
    app: '1.0.0',
    exportedAt: 1,
    profile: { userId: 'A'.repeat(80), displayName: 'Аня', nameColor: '#6ff0c4', avatarHash: null, createdAt: 1 },
    identity: null,
    friends: [], blocklist: [], dmMessages: [], sessions: [], peerStats: [], settings: [],
  };
}

async function backup(payload: BackupPayload) {
  return { ...payload, checksum: await backupChecksum(payload) };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.readProfile.mockResolvedValue({ id: 1, user_id: 'A'.repeat(80), display_name: 'Локально', name_color: '#6ff0c4', avatar_hash: null, created_at: 1 });
  db.readKeys.mockResolvedValue(null);
  db.listFriends.mockResolvedValue([]);
  db.listAllBlocks.mockResolvedValue([]);
  db.listAllDmMessages.mockResolvedValue([]);
  db.listAllSessions.mockResolvedValue([]);
  db.listPeerStats.mockResolvedValue([]);
  db.listSettings.mockResolvedValue([]);
  db.listAllOutbox.mockResolvedValue([]);
  for (const key of ['importFriend', 'importBlockEntry', 'importDmMessage', 'importSession', 'importPeerStats', 'writeSettingsBulk', 'saveKeys', 'saveProfile', 'importOutboxEntry', 'clearFriends', 'clearBlocks', 'clearDmMessages', 'clearSessions', 'clearPeerStats', 'clearSettings', 'clearOutbox', 'clearKeys', 'clearProfile']) {
    db[key as keyof typeof db].mockResolvedValue(true);
  }
});

describe('восстановление бэкапа', () => {
  it('при replace бэкапа без identity сохраняет локальные ключи и профиль', async () => {
    await restoreBackup(await backup(basePayload()), 'replace');
    expect(db.clearKeys).not.toHaveBeenCalled();
    expect(db.clearProfile).not.toHaveBeenCalled();
    expect(db.saveKeys).not.toHaveBeenCalled();
    expect(db.saveProfile).not.toHaveBeenCalled();
  });

  it('объединяет подписанный outbox только при совпадающей локальной identity', async () => {
    const identity = await createIdentity(1);
    const recipient = await createIdentity(2);
    db.readProfile.mockResolvedValue({ id: 1, user_id: identity.userId, display_name: 'Аня', name_color: '#6ff0c4', avatar_hash: null, created_at: 1 });
    db.readKeys.mockResolvedValue({
      public_jwk: JSON.stringify(identity.publicJwk),
      private_jwk: JSON.stringify(identity.privateJwk),
      created_at: identity.createdAt,
    });
    const envelope = createEnvelope('friend-request', { card: { name: 'Аня', color: '#6ff0c4', avatarHash: null } }, identity.userId, 'backup-test-room', { to: recipient.userId });
    envelope.sig = await signEnvelope(envelope, identity.privateJwk);
    const payload: BackupPayload = {
      ...basePayload(),
      profile: { ...basePayload().profile!, userId: identity.userId },
      identity: { publicJwk: identity.publicJwk, privateJwk: identity.privateJwk, createdAt: identity.createdAt },
      outbox: [{
        id: 'ULID123456789', toUserId: recipient.userId, payloadJson: JSON.stringify(envelope), sig: envelope.sig,
        createdAt: 1, attempts: 2, nextAttemptAt: 10, status: 'sent',
      }],
    };
    await restoreBackup(await backup(payload), 'merge');
    expect(db.importOutboxEntry).toHaveBeenCalledWith(expect.objectContaining({ id: 'ULID123456789', status: 'pending', nextAttemptAt: 0 }));
    expect(db.clearKeys).not.toHaveBeenCalled();
  });
});
