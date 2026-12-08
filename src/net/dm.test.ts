import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  addIncomingDm: vi.fn(), addOutgoingDm: vi.fn(), setDmImagePath: vi.fn(), setDmStatus: vi.fn(),
  getFriend: vi.fn(), listFriends: vi.fn(), removeFriend: vi.fn(), upsertFriend: vi.fn(),
  countOutbox: vi.fn(), enqueueOutbox: vi.fn(), listOutboxForPeer: vi.fn(), markOutboxDelivered: vi.fn(),
  markOutboxDeliveredByMessageId: vi.fn(), markOutboxSent: vi.fn(), deleteOutbox: vi.fn(),
  readSetting: vi.fn(), readSettingsByPrefix: vi.fn(), writeSetting: vi.fn(),
}));

vi.mock('../db/repo/dm', () => ({
  addIncomingDm: db.addIncomingDm, addOutgoingDm: db.addOutgoingDm, setDmImagePath: db.setDmImagePath, setDmStatus: db.setDmStatus,
}));
vi.mock('../db/repo/friends', () => ({ getFriend: db.getFriend, listFriends: db.listFriends, removeFriend: db.removeFriend, upsertFriend: db.upsertFriend }));
vi.mock('../db/repo/outbox', () => ({
  countOutbox: db.countOutbox, enqueueOutbox: db.enqueueOutbox, listOutboxForPeer: db.listOutboxForPeer,
  markOutboxDelivered: db.markOutboxDelivered, markOutboxDeliveredByMessageId: db.markOutboxDeliveredByMessageId,
  markOutboxSent: db.markOutboxSent, deleteOutbox: db.deleteOutbox,
}));
vi.mock('../db/repo/settings', () => ({ SETTINGS_KEYS: { friendPending: 'friend.pending', dmReadPrefix: 'dm.read.' }, readSetting: db.readSetting, readSettingsByPrefix: db.readSettingsByPrefix, writeSetting: db.writeSetting }));

import { handleDmEvent } from './dm';

const eventCard = { name: 'Боря', color: '#8ab4ff' };
const friendRequest = {
  v: 1, t: 'friend-request', id: 'ULID123456789', ts: 1,
  from: 'self-user', rid: 'room-id', d: {},
};

function context() {
  return {
    transport: { createSigned: vi.fn(), sendEnvelope: vi.fn(), sendJson: vi.fn() },
    selfUserId: 'self-user', identity: {} as never, profile: { name: 'Аня', color: '#6ff0c4' },
    notify: vi.fn(), onChange: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.getFriend.mockResolvedValue(null);
  db.listOutboxForPeer.mockResolvedValue([]);
  db.removeFriend.mockResolvedValue(true);
  db.upsertFriend.mockResolvedValue(true);
  db.readSetting.mockResolvedValue([]);
  db.writeSetting.mockResolvedValue(true);
});

describe('личные сообщения: взаимное подтверждение дружбы и отложенное удаление', () => {
  it('игнорирует friend-accept без друга или исходящей заявки', async () => {
    await handleDmEvent({ type: 'friend-accepted', from: 'peer-user', card: eventCard }, context());
    expect(db.upsertFriend).not.toHaveBeenCalled();
  });

  it('принимает friend-accept только при наличии исходящей заявки', async () => {
    db.listOutboxForPeer.mockResolvedValue([{ id: 'request-1', payloadJson: JSON.stringify({ ...friendRequest, to: 'peer-user' }) }]);
    await handleDmEvent({ type: 'friend-accepted', from: 'peer-user', card: eventCard }, context());
    expect(db.upsertFriend).toHaveBeenCalledWith(expect.objectContaining({ userId: 'peer-user', displayName: 'Боря' }));
  });

  it('применяет friend-remove из проверенной пачки outbox и безопасно повторяет удаление', async () => {
    const message = { v: 1, t: 'friend-remove', id: 'ULID123456789', ts: 1, from: 'peer-user', rid: 'room-id', d: {} };
    const ctx = context();
    await handleDmEvent({ type: 'dm-outbox', from: 'peer-user', messages: [message] }, ctx);
    await handleDmEvent({ type: 'dm-outbox', from: 'peer-user', messages: [message] }, ctx);
    expect(db.removeFriend).toHaveBeenCalledTimes(2);
    expect(ctx.notify).not.toHaveBeenCalled();
  });
});
