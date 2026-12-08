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

import { flushOutboxToPeer, handleDmEvent, sendFriendAccept, sendFriendRemove, sendFriendRequest } from './dm';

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
  vi.resetAllMocks();
  db.getFriend.mockResolvedValue(null);
  db.listOutboxForPeer.mockResolvedValue([]);
  db.removeFriend.mockResolvedValue(true);
  db.upsertFriend.mockResolvedValue(true);
  db.readSetting.mockResolvedValue([]);
  db.writeSetting.mockResolvedValue(true);
  db.deleteOutbox.mockResolvedValue(true);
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

  it.each(['request', 'accept'] as const)('после удаления и нового %s не отправляет старый friend-remove', async (action) => {
    const queue = new Map<string, { id: string; payloadJson: string; sig: string }>();
    const ctx = context();
    let sequence = 0;
    ctx.transport.createSigned.mockImplementation(async (type, data, to) => ({
      ...friendRequest, id: `ULID12345678${++sequence}`, t: type, d: data, to, sig: 'signature',
    }));
    db.enqueueOutbox.mockImplementation(async (entry) => {
      queue.set(entry.id, { id: entry.id, payloadJson: JSON.stringify(entry.payload), sig: entry.sig });
      return true;
    });
    db.listOutboxForPeer.mockImplementation(async () => [...queue.values()]);
    db.deleteOutbox.mockImplementation(async (id) => queue.delete(id));
    await sendFriendRemove(ctx, 'peer-user');
    expect([...queue.values()].map((entry) => JSON.parse(entry.payloadJson).t)).toEqual(['friend-remove']);
    if (action === 'request') {
      await sendFriendRequest(ctx, 'peer-user');
    } else {
      await sendFriendAccept(ctx, 'peer-user', eventCard);
    }
    ctx.transport.sendJson.mockReturnValue(true);
    await flushOutboxToPeer(ctx.transport, ctx.selfUserId, 'peer-user');
    expect(ctx.transport.sendJson).toHaveBeenCalledWith('dm-outbox-offer', {
      messages: [expect.objectContaining({ t: `friend-${action}`, to: 'peer-user' })],
    }, 'peer-user');
  });

  it('удаление отменяет старые заявки и подтверждения', async () => {
    db.listOutboxForPeer.mockResolvedValue([
      { id: 'request', payloadJson: JSON.stringify(friendRequest) },
      { id: 'accept', payloadJson: JSON.stringify({ ...friendRequest, t: 'friend-accept' }) },
      { id: 'message', payloadJson: JSON.stringify({ ...friendRequest, t: 'dm-message' }) },
    ]);
    db.deleteOutbox.mockResolvedValue(true);
    await sendFriendRemove(context(), 'peer-user');
    expect(db.deleteOutbox.mock.calls).toEqual([['request'], ['accept']]);
  });

  it('не отправляет новую заявку, если старое удаление не удалось отменить', async () => {
    db.listOutboxForPeer.mockResolvedValue([{ id: 'remove', payloadJson: JSON.stringify({ ...friendRequest, t: 'friend-remove' }) }]);
    db.deleteOutbox.mockResolvedValue(false);
    const ctx = context();
    await expect(sendFriendRequest(ctx, 'peer-user')).rejects.toThrow('Не удалось отменить');
    expect(ctx.transport.createSigned).not.toHaveBeenCalled();
  });

  it('помечает отправленной только корректную запись после отфильтрованных', async () => {
    const envelope = {
      ...friendRequest, t: 'dm-message', to: 'peer-user', sig: 'signature',
      d: { msgId: 'message-123456', kind: 'text', text: 'После переноса', ts: 1 },
    };
    db.listOutboxForPeer.mockResolvedValue([
      { id: 'broken', payloadJson: '{', sig: 'signature' },
      { id: 'foreign', payloadJson: JSON.stringify({ ...envelope, from: 'other-user' }), sig: 'signature' },
      { id: envelope.id, payloadJson: JSON.stringify(envelope), sig: envelope.sig },
    ]);
    const ctx = context();
    ctx.transport.sendJson.mockReturnValue(true);
    expect(await flushOutboxToPeer(ctx.transport, ctx.selfUserId, 'peer-user')).toBe(1);
    expect(ctx.transport.sendJson).toHaveBeenCalledWith('dm-outbox-offer', { messages: [envelope] }, 'peer-user');
    expect(db.markOutboxSent.mock.calls).toEqual([[envelope.id, expect.any(Number)]]);
    expect(db.setDmStatus.mock.calls).toEqual([['message-123456', 'sent']]);
  });

  it('сохраняет очередь и статус pending при отказе транспорта', async () => {
    const envelope = { ...friendRequest, to: 'peer-user', sig: 'signature' };
    db.listOutboxForPeer.mockResolvedValue([{ id: envelope.id, payloadJson: JSON.stringify(envelope), sig: envelope.sig }]);
    const ctx = context();
    ctx.transport.sendJson.mockReturnValue(false);
    expect(await flushOutboxToPeer(ctx.transport, ctx.selfUserId, 'peer-user')).toBe(0);
    expect(db.markOutboxSent).not.toHaveBeenCalled();
    expect(db.setDmStatus).not.toHaveBeenCalled();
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
