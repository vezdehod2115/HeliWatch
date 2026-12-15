import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createIdentity, identityFromStored, signEnvelope, verifyEnvelopeWithUserId, type Identity } from '../net/identity';
import { createEnvelope, type Envelope } from '../net/protocol';
import { BACKUP_FORMAT, BACKUP_SCHEMA, backupChecksum, type BackupFile, type BackupPayload } from './backupFormat';
import type { IdentityGuard, SqlStatement } from './index';

const bridge = vi.hoisted(() => ({
  current: null as DatabaseSync | null,
  invoke: vi.fn(),
  beforeBatch: null as (() => void) | null,
  files: new Map<string, Uint8Array>(),
  failFileWrite: false,
  failSelect: '',
}));

// Mock only Tauri IPC. Repositories, restore SQL, crypto, and networking code are real.
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock('@tauri-apps/plugin-fs', () => ({
  readTextFile: vi.fn(), writeTextFile: vi.fn(),
  BaseDirectory: { AppData: 1, AppCache: 2 },
  exists: async () => true, mkdir: async () => {},
  readFile: async (path: string) => {
    const bytes = bridge.files.get(path);
    if (!bytes) throw new Error('file missing');
    return bytes.slice();
  },
  writeFile: async (path: string, bytes: Uint8Array) => {
    if (bridge.failFileWrite) throw new Error('avatar write failed');
    bridge.files.set(path, bytes.slice());
  },
}));
vi.mock('../native/nativeBridge', () => ({ isNativeRuntime: () => true }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke }));
vi.mock('@tauri-apps/plugin-sql', () => ({ default: { load: async () => ({
  select: async (query: string, values: SQLInputValue[]) => {
    if (bridge.failSelect && query.includes(`FROM ${bridge.failSelect}`)) throw new Error('SQLite read failed');
    const statement = bridge.current!.prepare(query);
    return /\$\d/.test(query)
      ? statement.all(Object.fromEntries(values.map((v, i) => [`$${i + 1}`, v]))) : statement.all(...values);
  },
  execute: async (query: string, values: SQLInputValue[]) => {
    const statement = bridge.current!.prepare(query);
    return /\$\d/.test(query)
      ? statement.run(Object.fromEntries(values.map((v, i) => [`$${i + 1}`, v]))) : statement.run(...values);
  },
}) } }));

import { buildBackupFile, exportBackup, importBackup, restoreBackup } from './backup';
import { open, save } from '@tauri-apps/plugin-dialog';
import { readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';
import { readProfile, saveProfile } from './repo/profile';
import { readKeys, saveKeys } from './repo/keys';
import { importFriend } from './repo/friends';
import { listAllDmMessages } from './repo/dm';
import { listAllOutbox, listDueOutbox } from './repo/outbox';
import { saveAvatar, readAvatarBytes } from './repo/media';
import { sha256Hex } from '../net/blobs';
import { base64UrlEncode } from '../net/identity';
import { flushOutboxToPeer, handleDmEvent, sendDmText, sendDmImageMessage, sendFriendRequest, sendFriendAccept, sendFriendRemove, type DmContext, type DmTransportLike } from '../net/dm';

const opened: DatabaseSync[] = [];
function database(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  // Use the production migration SQL, including CHECK constraints.
  const rust = readFileSync(new URL('../../src-tauri/src/db.rs', import.meta.url), 'utf8');
  for (const match of rust.matchAll(/sql: r#"([\s\S]*?)"#,/g)) db.exec(match[1]!);
  opened.push(db);
  return db;
}

function snapshot(db = bridge.current!) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[];
  return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]));
}

function basePayload(): BackupPayload {
  return {
    format: BACKUP_FORMAT, schema: BACKUP_SCHEMA, app: '1.0.0', exportedAt: 1,
    profile: { userId: 'A'.repeat(80), displayName: 'Аня', nameColor: '#6ff0c4', avatarHash: null, createdAt: 1 },
    identity: null,
    friends: [], blocklist: [], dmMessages: [], sessions: [], peerStats: [], settings: [],
  };
}
async function backup(payload: BackupPayload): Promise<BackupFile> {
  return { ...payload, checksum: await backupChecksum(payload) };
}
async function persistIdentity(identity: Identity) {
  expect(await saveKeys(JSON.stringify(identity.publicJwk), JSON.stringify(identity.privateJwk), identity.createdAt)).toBe(true);
  expect(await saveProfile({ userId: identity.userId, displayName: 'Аня', nameColor: '#6ff0c4', avatarHash: null, createdAt: identity.createdAt })).toBe(true);
}

beforeEach(() => {
  bridge.current = database();
  bridge.beforeBatch = null;
  bridge.files.clear();
  bridge.failFileWrite = false;
  bridge.failSelect = '';
  vi.mocked(writeTextFile).mockClear();
  vi.mocked(save).mockClear();
  bridge.invoke.mockReset();
  bridge.invoke.mockImplementation(async (command: string, args: { statements: SqlStatement[]; identityGuard: IdentityGuard | null }) => {
    expect(command).toBe('db_execute_atomic');
    bridge.beforeBatch?.();
    const db = bridge.current!;
    db.exec('BEGIN IMMEDIATE');
    try {
      const guard = args.identityGuard;
      if (guard) {
        const matches = db.prepare(`SELECT k.id FROM keys k JOIN profile p ON p.id = k.id
          WHERE k.id = 1 AND k.public_jwk = ? AND k.private_jwk = ? AND p.user_id = ?`)
          .get(guard.publicJwk, guard.privateJwk, guard.userId);
        if (!matches) throw new Error('Локальная идентичность изменилась во время импорта');
      }
      const changed = args.statements.map(({ query, values }) => Number(db.prepare(query).run(...values as SQLInputValue[]).changes));
      db.exec('COMMIT');
      return changed;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  });
});

afterEach(() => { for (const db of opened.splice(0)) db.close(); });

describe('backup restore with real SQLite', () => {
  it.each(['profile', 'keys', 'friends', 'blocklist', 'dm_messages', 'sessions', 'peer_stats', 'settings', 'outbox'])(
    'export aborts on failed SELECT %s, then permits a clean retry', async (table) => {
      bridge.failSelect = table;
      const result = await exportBackup({ includeIdentity: true });
      expect(result).toEqual({ ok: false, error: expect.stringContaining('SQLite') });
      expect(save).not.toHaveBeenCalled();
      expect(writeTextFile).not.toHaveBeenCalled();
      bridge.failSelect = '';
      const file = await buildBackupFile({ includeIdentity: true });
      expect(file.friends).toEqual([]);
      expect(file.checksum).toBeTruthy();
    });
  it.each(['text', 'image', 'request', 'accept', 'remove'] as const)(
    'отказ SQLite на любом шаге %s сохраняет историю, друга и очередь', async (kind) => {
      const identity = await createIdentity(1);
      const transport: DmTransportLike = {
        createSigned: async (type, data, to) => {
          const envelope = createEnvelope(type, data, identity.userId, 'test-room', { to });
          envelope.sig = await signEnvelope(envelope, identity.privateJwk);
          return envelope;
        },
        sendEnvelope: vi.fn(() => true), sendJson: vi.fn(() => true), hasPeer: () => true,
      };
      const ctx: DmContext = { identity, transport, selfUserId: identity.userId,
        profile: { name: 'Аня', color: '#6ff0c4' }, notify: vi.fn() };
      const peer = 'peer';
      await importFriend({ userId: peer, displayName: 'Друг', nameColor: '#6ff0c4', avatarHash: null,
        addedAt: 1, lastMeetAt: null, blocked: false });
      bridge.current!.exec(`INSERT INTO outbox VALUES ('old', 'peer', '{"t":"friend-remove"}', NULL, 1, 0, 0, 'pending')`);
      const send = () => kind === 'text' ? sendDmText(ctx, peer, 'Черновик')
        : kind === 'image' ? sendDmImageMessage(ctx, peer, 'image-12345', 'media/photo.jpg')
        : kind === 'request' ? sendFriendRequest(ctx, peer)
        : kind === 'accept' ? sendFriendAccept(ctx, peer)
        : sendFriendRemove(ctx, peer);
      const targets = kind === 'text' || kind === 'image' ? ['dm_messages', 'outbox']
        : kind === 'accept' ? ['outbox', 'friends', 'settings']
        : kind === 'remove' ? ['outbox', 'settings'] : ['outbox'];
      for (const table of targets) {
        bridge.current!.exec(`CREATE TRIGGER fail_write BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
        const before = snapshot();
        if (kind === 'remove') await expect(send()).rejects.toThrow('Не удалось сохранить');
        else expect(await send()).toBeFalsy();
        expect(snapshot()).toEqual(before);
        expect(transport.sendEnvelope).not.toHaveBeenCalled();
        bridge.current!.exec('DROP TRIGGER fail_write');
      }
      await send();
      expect(transport.sendEnvelope).toHaveBeenCalledTimes(1);
      if (kind === 'text' || kind === 'image') {
        const messages = await listAllDmMessages();
        expect(messages).toHaveLength(1);
        expect(messages[0]?.imagePath).toBe(kind === 'image' ? 'media/photo.jpg' : null);
      }
    });

  it('importBackup reports a failed SQLite write without success stats or changed data', async () => {
    await persistIdentity(await createIdentity(1));
    bridge.current!.exec(`INSERT INTO settings VALUES ('keep', '1');
      CREATE TRIGGER fail_import BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, 'import failed'); END;`);
    const before = snapshot();
    vi.mocked(open).mockResolvedValue('backup.json');
    vi.mocked(readTextFile).mockResolvedValue(JSON.stringify(await backup({ ...basePayload(), settings: [{ key: 'fail', value: 2 }] })));
    const result = await importBackup('replace');
    expect(result).toEqual({ ok: false, error: expect.stringContaining('import failed') });
    expect(result.stats).toBeUndefined();
    expect(snapshot()).toEqual(before);
  });
  it('replaces profile appearance while preserving local ID, keys and all outbox states without identity', async () => {
    await persistIdentity(await createIdentity(1));
    bridge.current!.exec("INSERT INTO outbox VALUES ('local', 'peer', '{}', NULL, 1, 7, 900, 'delivered')");
    const keys = await readKeys();
    const profile = await readProfile();
    const outbox = await listAllOutbox();
    const payload = basePayload();
    payload.profile!.displayName = 'Перенесённый ник';
    payload.profile!.nameColor = '#aabbcc';
    const stats = await restoreBackup(await backup(payload), 'replace');
    expect(await readKeys()).toEqual(keys);
    expect(await readProfile()).toEqual({ ...profile, display_name: 'Перенесённый ник', name_color: '#aabbcc' });
    expect(stats).toMatchObject({ profile: true, identity: false });
    expect(await listAllOutbox()).toEqual(outbox);
  });

  const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII='), (char) => char.charCodeAt(0));

  it.each([true, false])('transfers nickname, color and avatar bytes to another device (includeIdentity=%s)', async (includeIdentity) => {
    const source = await createIdentity(1);
    await persistIdentity(source);
    const hash = await saveAvatar(png, 'image/png');
    expect(hash).toBe(await sha256Hex(png));
    await saveProfile({ userId: source.userId, displayName: 'Мой ник 🌙', nameColor: '#aabbcc', avatarHash: hash, createdAt: 1 });
    const file = JSON.parse(JSON.stringify(await buildBackupFile({ includeIdentity }))) as BackupFile;
    expect(file.profileAvatar).toEqual({ hash, mime: 'image/png', data: base64UrlEncode(png) });
    expect(file.identity !== null).toBe(includeIdentity);

    bridge.current = database();
    bridge.files.clear(); // No source files or indexes on the destination device.
    const destination = await createIdentity(2);
    await persistIdentity(destination);
    const destinationKeys = await readKeys();
    const stats = await restoreBackup(file, 'replace');
    expect(stats).toMatchObject({ profile: true, identity: includeIdentity });
    expect(stats.warnings).toBeUndefined();
    expect(await readProfile()).toMatchObject({
      user_id: includeIdentity ? source.userId : destination.userId,
      display_name: 'Мой ник 🌙', name_color: '#aabbcc', avatar_hash: hash,
      created_at: includeIdentity ? 1 : 2,
    });
    expect(await readAvatarBytes(hash!)).toEqual(png);
    if (!includeIdentity) expect(await readKeys()).toEqual(destinationKeys);
  });

  it('merge keeps the current profile and does not stage the imported avatar', async () => {
    const hash = await sha256Hex(png);
    await persistIdentity(await createIdentity(1));
    const before = await readProfile();
    const file = await backup({ ...basePayload(), profile: { ...basePayload().profile!, avatarHash: hash },
      profileAvatar: { hash, mime: 'image/png', data: base64UrlEncode(png) } });
    expect((await restoreBackup(file, 'merge')).profile).toBe(false);
    expect(await readProfile()).toEqual(before);
    expect(bridge.files.size).toBe(0);
  });

  it('restores an older backup nickname and explains that its avatar image was not included', async () => {
    await persistIdentity(await createIdentity(1));
    const stats = await restoreBackup(await backup({ ...basePayload(),
      profile: { ...basePayload().profile!, displayName: 'Старый ник', avatarHash: 'old-hash' } }), 'replace');
    expect(await readProfile()).toMatchObject({ display_name: 'Старый ник', avatar_hash: 'old-hash' });
    expect(stats.warnings).toEqual([expect.stringContaining('нет картинки аватара')]);
  });

  it.each(['bytes', 'mime', 'hash-link', 'encoding', 'file-write', 'sqlite'])('rejects avatar failure %s without changing any database table', async (fault) => {
    await persistIdentity(await createIdentity(1));
    const hash = await sha256Hex(png);
    const payload: BackupPayload = { ...basePayload(), profile: { ...basePayload().profile!, avatarHash: hash },
      profileAvatar: { hash, mime: 'image/png', data: base64UrlEncode(png) } };
    if (fault === 'bytes') payload.profileAvatar!.data = base64UrlEncode(new Uint8Array([1, 2, 3]));
    if (fault === 'mime') payload.profileAvatar!.mime = 'image/jpeg';
    if (fault === 'hash-link') payload.profileAvatar!.hash = '0'.repeat(64);
    if (fault === 'encoding') payload.profileAvatar!.data = 'A';
    if (fault === 'file-write') bridge.failFileWrite = true;
    if (fault === 'sqlite') bridge.current!.exec("CREATE TRIGGER fail_avatar BEFORE INSERT ON avatars BEGIN SELECT RAISE(ABORT, 'avatar index failed'); END;");
    const before = snapshot();
    vi.mocked(open).mockResolvedValue('backup.json');
    vi.mocked(readTextFile).mockResolvedValue(JSON.stringify(await backup(payload)));
    const result = await importBackup('replace');
    expect(result.ok).toBe(false);
    expect(result.stats).toBeUndefined();
    expect(snapshot()).toEqual(before);
    if (fault !== 'sqlite') expect(bridge.invoke).not.toHaveBeenCalled();
  });

  it('does not silently export a hash when the selected avatar file is missing', async () => {
    const identity = await createIdentity(1);
    await persistIdentity(identity);
    await saveProfile({ userId: identity.userId, displayName: 'Ник', nameColor: '#aabbcc', avatarHash: '0'.repeat(64), createdAt: 1 });
    await expect(buildBackupFile({ includeIdentity: false })).rejects.toThrow('Не удалось прочитать аватар');
  });

  it.each(['replace', 'merge'] as const)('rolls back every table on a late SQLite write failure in %s', async (mode) => {
    await persistIdentity(await createIdentity(1));
    bridge.current!.exec(`INSERT INTO settings VALUES ('local', 'true');
      INSERT INTO friends VALUES ('old', 'Old', '#fff', NULL, 1, NULL, 0);
      INSERT INTO outbox VALUES ('pending', 'peer', '{}', NULL, 1, 7, 900, 'pending');
      INSERT INTO outbox VALUES ('sent', 'peer', '{}', NULL, 2, 4, 950, 'sent');
      INSERT INTO outbox VALUES ('delivered', 'peer', '{}', NULL, 3, 9, 990, 'delivered');
      CREATE TRIGGER fail_setting BEFORE INSERT ON settings WHEN NEW.key = 'explode'
      BEGIN SELECT RAISE(ABORT, 'injected SQLite write failure'); END;`);
    const before = snapshot();
    const payload = basePayload();
    payload.friends.push({ userId: 'new', displayName: 'New', nameColor: '#fff', avatarHash: null, addedAt: 2, lastMeetAt: null, blocked: false });
    payload.settings = [{ key: 'first', value: 1 }, { key: 'explode', value: 2 }];
    await expect(restoreBackup(await backup(payload), mode)).rejects.toThrow('injected SQLite write failure');
    expect(snapshot()).toEqual(before);
    expect(bridge.invoke).toHaveBeenCalledTimes(1); // No compensating restore.
  });

  it('rolls back a failure after keys have been written and outbox has been cleared', async () => {
    await persistIdentity(await createIdentity(1));
    bridge.current!.exec(`INSERT INTO outbox VALUES ('delivered', 'peer', '{}', NULL, 3, 9, 990, 'delivered');
      CREATE TRIGGER fail_profile BEFORE INSERT ON profile BEGIN SELECT RAISE(ABORT, 'profile failed'); END;`);
    const before = snapshot();
    const identity = await createIdentity(2);
    const payload = { ...basePayload(), profile: { ...basePayload().profile!, userId: identity.userId }, identity };
    await expect(restoreBackup(await backup(payload), 'replace')).rejects.toThrow('profile failed');
    expect(snapshot()).toEqual(before);
  });

  it.each(['checksum', 'missing-setting', 'session-reason', 'nonfinite', 'private-key', 'profile-id', 'missing-profile', 'outbox-signature', 'outbox-id'])(
    'rejects %s before opening a write transaction', async (fault) => {
      await persistIdentity(await createIdentity(1));
      const identity = await createIdentity(2);
      const payload: BackupPayload = { ...basePayload(), profile: { ...basePayload().profile!, userId: identity.userId }, identity };
      if (fault === 'missing-setting') payload.settings = [{ key: 'bad' } as never];
      if (fault === 'session-reason') payload.sessions = [{ id: 's', roomCode: 'room', mode: 'site', startedAt: 1, endedAt: 2, lastHeartbeat: 2, endReason: 'bad' as never, peers: [], hostUserId: null }];
      if (fault === 'private-key') payload.identity = { ...identity, privateJwk: (await createIdentity(3)).privateJwk };
      if (fault === 'profile-id') payload.profile!.userId = 'wrong';
      if (fault === 'missing-profile') payload.profile = null;
      if (fault.startsWith('outbox-')) {
        const envelope = createEnvelope('friend-remove', {}, identity.userId, 'room', { to: identity.userId });
        envelope.sig = await signEnvelope(envelope, identity.privateJwk);
        payload.outbox = [{ id: fault === 'outbox-id' ? 'wrong-id' : envelope.id, toUserId: identity.userId, payloadJson: JSON.stringify(envelope), sig: fault === 'outbox-signature' ? 'bad' : envelope.sig, createdAt: 1, attempts: 0, nextAttemptAt: 0, status: 'pending' }];
      }
      // Invalid shapes can still have a correct checksum; validation is mandatory at restoreBackup itself.
      const file = await backup(payload);
      if (fault === 'checksum') file.checksum = '0'.repeat(64);
      if (fault === 'nonfinite') file.exportedAt = Infinity;
      const before = snapshot();
      await expect(restoreBackup(file, 'replace')).rejects.toThrow();
      expect(bridge.invoke).not.toHaveBeenCalled();
      expect(snapshot()).toEqual(before);
    },
  );

  it('merge preserves existing settings and peer stats, and reports only newly inserted settings', async () => {
    bridge.current!.exec(`INSERT INTO settings VALUES ('local', '1');
      INSERT INTO peer_stats VALUES ('peer', 'day', 9, 90, 20, 10, '{}', 8);`);
    const file = await backup({ ...basePayload(), settings: [{ key: 'local', value: 2 }, { key: 'new', value: 3 }],
      peerStats: [{ peerUserId: 'peer', day: 'day', sessions: 1, secondsTotal: 1, secondsVoice: 1, secondsWatch: 1, modes: {}, lastMeetAt: 1 }] });
    expect((await restoreBackup(file, 'merge')).settings).toBe(1);
    expect(bridge.current!.prepare("SELECT value_json FROM settings WHERE key = 'local'").get()).toEqual({ value_json: '1' });
    expect(bridge.current!.prepare('SELECT sessions FROM peer_stats').get()).toEqual({ sessions: 9 });
  });

  it('transfers signed outbox from one SQLite device to another, delivers and acknowledges without duplicates', async () => {
    const sender = await createIdentity(1);
    const receiver = await createIdentity(2);
    await persistIdentity(sender);
    await importFriend({ userId: receiver.userId, displayName: 'Receiver', nameColor: '#fff', avatarHash: null, addedAt: 1, lastMeetAt: null, blocked: false });
    const senderTransport: DmTransportLike = {
      createSigned: async (type, data, to) => {
        const envelope = createEnvelope(type, data, sender.userId, 'transfer-room', { to });
        envelope.sig = await signEnvelope(envelope, sender.privateJwk);
        return envelope;
      },
      sendEnvelope: () => false, sendJson: () => false, hasPeer: () => false,
    };
    const context = (identity: Identity, transport: DmTransportLike): DmContext => ({
      identity, selfUserId: identity.userId, transport, profile: { name: 'Name', color: '#fff' }, notify: vi.fn(),
    });
    const messageId = await sendDmText(context(sender, senderTransport), receiver.userId, 'Сообщение после переноса');
    expect(messageId).not.toBeNull();
    const exported = await buildBackupFile({ includeIdentity: true });
    expect(exported.outbox).toHaveLength(1);
    const sourceDb = bridge.current!;
    const restoredDb = database();
    bridge.current = restoredDb;
    await persistIdentity(await createIdentity(3));
    await restoreBackup(exported, 'replace');
    const restoredKeys = (await readKeys())!;
    const restoredIdentity = await identityFromStored(JSON.parse(restoredKeys.public_jwk), JSON.parse(restoredKeys.private_jwk), restoredKeys.created_at);
    expect(restoredIdentity.userId).toBe(sender.userId);
    const restored = await listDueOutbox(0);
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ status: 'pending', nextAttemptAt: 0, payloadJson: exported.outbox![0]!.payloadJson });
    let offered: Envelope[] = [];
    senderTransport.sendJson = (type, data, to) => {
      expect(type).toBe('dm-outbox-offer');
      expect(to).toBe(receiver.userId);
      offered = (data as { messages: Envelope[] }).messages;
      return true;
    };
    expect(await flushOutboxToPeer(senderTransport, sender.userId, receiver.userId)).toBe(1);
    expect((await listAllOutbox())[0]!.status).toBe('sent');
    const receiverDb = database();
    bridge.current = receiverDb;
    await persistIdentity(receiver);
    await importFriend({ userId: sender.userId, displayName: 'Sender', nameColor: '#fff', avatarHash: null, addedAt: 1, lastMeetAt: null, blocked: false });
    const acknowledgements: string[] = [];
    const receiverTransport: DmTransportLike = { ...senderTransport, sendJson: (type, data, to) => {
      expect(type).toBe('dm-ack');
      expect(to).toBe(sender.userId);
      acknowledgements.push((data as { msgId: string }).msgId);
      return true;
    } };
    // The real transport verifies signatures before dispatching dm-outbox.
    for (const envelope of offered) {
      expect(envelope.from).toBe(sender.userId);
      expect(envelope.to).toBe(receiver.userId);
      expect(await verifyEnvelopeWithUserId(envelope, sender.userId)).toBe(true);
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      await handleDmEvent({ type: 'dm-outbox', from: sender.userId, messages: offered }, context(receiver, receiverTransport));
    }
    expect(await listAllDmMessages()).toEqual([expect.objectContaining({ id: messageId, dir: 'in', status: 'delivered', body: 'Сообщение после переноса' })]);
    expect(acknowledgements).toEqual([messageId, messageId]);
    bridge.current = restoredDb;
    for (const msgId of acknowledgements) await handleDmEvent({ type: 'dm-ack', from: receiver.userId, msgId }, context(restoredIdentity, senderTransport));
    expect(await listDueOutbox()).toEqual([]);
    expect((await listAllOutbox())[0]!.status).toBe('delivered');
    expect((await listAllDmMessages())[0]!.status).toBe('delivered');
    expect(await flushOutboxToPeer(senderTransport, sender.userId, receiver.userId)).toBe(0);
    bridge.current = sourceDb;
    expect((await listAllOutbox())[0]!.status).toBe('pending'); // Source device was not mutated.
  });

  it('merges only matching identity and never revives delivered outbox rows', async () => {
    const identity = await createIdentity(1);
    await persistIdentity(identity);
    const envelope = createEnvelope('friend-remove', {}, identity.userId, 'room', { to: identity.userId });
    envelope.sig = await signEnvelope(envelope, identity.privateJwk);
    const entry = { id: envelope.id, toUserId: identity.userId, payloadJson: JSON.stringify(envelope), sig: envelope.sig, createdAt: 1, attempts: 4, nextAttemptAt: 900, status: 'sent' as const };
    const file = await backup({ ...basePayload(), identity, profile: { ...basePayload().profile!, userId: identity.userId }, outbox: [entry] });
    expect((await restoreBackup(file, 'merge')).identity).toBe(false);
    expect(await listAllOutbox()).toEqual([{ ...entry, status: 'pending', nextAttemptAt: 0 }]);
    bridge.current!.prepare("UPDATE outbox SET status = 'delivered', next_attempt_at = 888").run();
    await restoreBackup(file, 'merge');
    expect((await listAllOutbox())[0]).toMatchObject({ status: 'delivered', nextAttemptAt: 888 });
    const { checksum: _oldChecksum, ...payload } = file;
    await restoreBackup(await backup({ ...payload, outbox: [{ ...entry, status: 'delivered' }] }), 'replace');
    expect(await listAllOutbox()).toEqual([]);
  });

  it('refuses foreign merge identity and a local identity changed immediately before the transaction', async () => {
    const identity = await createIdentity(1);
    await persistIdentity(identity);
    const envelope = createEnvelope('friend-remove', {}, identity.userId, 'room', { to: identity.userId });
    envelope.sig = await signEnvelope(envelope, identity.privateJwk);
    const file = await backup({ ...basePayload(), identity, profile: { ...basePayload().profile!, userId: identity.userId }, outbox: [
      { id: envelope.id, toUserId: identity.userId, payloadJson: JSON.stringify(envelope), sig: envelope.sig, createdAt: 1, attempts: 3, nextAttemptAt: 900, status: 'sent' },
    ] });
    await persistIdentity(await createIdentity(2));
    const before = snapshot();
    await expect(restoreBackup(file, 'merge')).rejects.toThrow('другой идентичности');
    expect(bridge.invoke).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
    await persistIdentity(identity);
    bridge.beforeBatch = () => bridge.current!.exec("UPDATE profile SET user_id = 'concurrently-changed'");
    await expect(restoreBackup(file, 'merge')).rejects.toThrow('изменилась');
    expect(await listAllOutbox()).toEqual([]);
  });
});
